import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixture } from "../fixture.ts";
import { record } from "./record.ts";

const pr = "https://github.com/other/lib/pull/42";
const finding = {
  id: "F1",
  severity: "High",
  rank: 1,
  category: "Compatibility",
  title: "Removed legacy_code",
  location: { path: "api/openapi.yaml", startLine: 64, line: 68, side: "RIGHT" },
  body: "Existing clients that send legacy_code will now receive a 400 response.",
  recommendation: { action: "keep", reason: "Published clients still depend on this field." },
  draftComment: "Keep legacy_code in the request schema to preserve existing clients.",
};

async function start(t: TestContext, name: string, review?: "changes" | "clean") {
  const { read, cli, configure, suite, home } = fixture(t);
  const { sha } = suite();
  configure({
    review: {
      params: { pr: { type: "pr" } },
      repos: ["example/app", "{{.pr}}"],
      brief: "Review {{.pr}}",
      items: [
        { kind: "step", name: "inspect", prompt: "/oas-review" },
        { kind: "gate", name: "triage", action: "findings" },
        ...(review
          ? [
              { kind: "step", name: "compose", prompt: "/draft-review" },
              { kind: "gate", name: "publish", action: "submit-review" },
            ]
          : []),
      ],
    },
  });
  const { id, workspace } = JSON.parse((await cli("queue", "review", pr)).stdout);
  const put = (file: string, value: unknown) => writeFileSync(join(workspace, file), JSON.stringify(value));
  put("findings", review === "clean" ? [] : [finding]);
  if (review) {
    put(
      "draft",
      review === "clean"
        ? { event: "APPROVE", body: "The new optional field preserves existing clients.", why: "No breaking changes." }
        : {
            event: "COMMENT",
            body: "One compatibility issue remains in the request schema.",
            why: "Confirm client usage.",
          },
    );
    const side = { repo: { full_name: "other/lib" } };
    const pull = { number: 42, state: "open", base: side, head: { ...side, sha } };
    writeFileSync(
      join(home, "gh"),
      `#!/bin/sh
case "$4" in
  user) echo '{"id":7}' ;;
  repos/other/lib/pulls/42) echo '${JSON.stringify(pull)}' ;;
  repos/other/lib/pulls/42/reviews/42) echo '{"id":42,"user":{"id":7},"commit_id":"${sha}","state":"CHANGES_REQUESTED"}' ;;
  *) exit 1 ;;
esac
`,
    );
  }
  put("resume", true);
  put("report", {
    status: "done",
    produced: [],
    posted: review
      ? [{ id: "review", url: `${pr}#pullrequestreview-42` }]
      : [{ id: finding.id, url: `${pr}#discussion_r42` }],
    missing: [],
  });
  put("finish", "");
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  if (review === "clean") await page.getByLabel("Review action").waitFor();
  else await page.getByText("Review Findings").waitFor();
  return {
    page,
    click,
    shot,
    workspace,
    show: () => read("show", id),
    put,
  };
}

test("change the recommended verdict and submit one review", async (t) => {
  const { page, click, shot, show } = await start(t, "submit-review", "changes");
  await shot("triage");
  await click(page.getByRole("button", { name: "Draft review (1 kept)" }));
  const action = page.getByLabel("Review action");
  assert.equal(await action.inputValue(), "COMMENT");
  await page.getByText(finding.draftComment, { exact: true }).waitFor();
  await shot("draft");
  await action.selectOption("REQUEST_CHANGES");
  const submit = page.getByRole("button", { name: "Submit review: Request changes" });
  await submit.scrollIntoViewIfNeeded();
  await shot("verdict");
  await click(submit);
  await page.getByText("Run 1: done").waitFor();
  assert.deepEqual((await show()).batch.posted, [{ id: "review", url: `${pr}#pullrequestreview-42` }]);
  await shot("submitted");
});

test("skip a clean review without posting the recommended approval", async (t) => {
  const { page, click, shot, show } = await start(t, "skip-review", "clean");
  await page.getByRole("button", { name: "Submit review: Approve" }).waitFor();
  await shot("approval");
  await click(page.getByLabel("Include", { exact: true }));
  const skip = page.getByRole("button", { name: "Skip posting" });
  await skip.waitFor();
  await shot("excluded");
  await click(skip);
  await page.getByText("Run 1: done").waitFor();
  assert.deepEqual((await show()).batch.posted, []);
  await shot("skipped");
});

test("refine a Finding, approve its Draft separately and complete the review", async (t) => {
  const { page, click, shot, show, put } = await start(t, "findings-review");
  await shot("initial-findings");
  await page.getByLabel("Ask or refine").fill("Check whether mobile clients still send it.");
  put("findings", [{ ...finding, body: "Mobile clients still send legacy_code in every request." }]);
  await click(page.getByRole("button", { name: "Ask or refine" }));
  await page.getByText("Mobile clients still send legacy_code in every request.").waitFor();
  await shot("refined-finding");
  await click(page.getByRole("button", { name: "Draft 1 kept" }));
  const approve = page.getByRole("button", { name: "Approve (1)" });
  await approve.waitFor();
  await shot("separate-approval");
  await click(approve);
  await page.getByText("Run 1: done").waitFor();
  assert.equal((await show()).status, "done");
  await shot("review-complete");
});

test("drop all Findings and continue without posting", async (t) => {
  const { page, click, shot, show, workspace } = await start(t, "findings-no-post");
  await shot("review-findings");
  await click(page.getByLabel("Drop", { exact: true }));
  const continueButton = page.getByRole("button", { name: "Continue without posting" });
  await continueButton.waitFor();
  await shot("nothing-kept");
  await click(continueButton);
  await page.getByText("Run 1: done").waitFor();
  const run = await show();
  assert.equal(run.status, "done");
  assert.equal(run.steps.length, 1);
  assert.ok(!existsSync(join(workspace, run.folder!, run.step, "DRAFT.json")));
  await shot("complete-without-post");
});
