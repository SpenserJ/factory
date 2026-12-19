import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { browserContext } from "./browser.ts";
import { findings, type Run } from "../shared/index.ts";
import { fixture } from "./fixture.ts";

const pr = "https://github.com/other/lib/pull/42";
const first = {
  id: "F1",
  severity: "High",
  rank: 1,
  category: "Compatibility",
  title: "Removed field",
  location: { path: "api.yaml", startLine: 8, line: 10, side: "LEFT" },
  body: "Breaks existing clients",
  recommendation: { action: "keep", reason: "Published API" },
  draftComment: "Restore the field.",
};
const second = {
  ...first,
  id: "F2",
  rank: 2,
  title: "Naming",
  location: { surface: "Overview" },
  draftComment: "Rename this.",
  recommendation: { action: "drop", reason: "Style only" },
};

function setup(t: TestContext, prompt = "/oas-review", following: object[] = []) {
  const { read, home, configure, cli, suite } = fixture(t);
  const { root } = suite();
  configure({
    review: {
      params: { pr: { type: "pr" } },
      repos: ["example/app", "{{.pr}}"],
      brief: "Review {{.pr}}",
      items: [
        { kind: "step", name: "inspect", prompt },
        { kind: "gate", name: "triage", action: "findings" },
        ...following,
      ],
    },
  });
  const queue = (...args: string[]) => cli("queue", ...args, "review", pr);
  async function start(items: object[]) {
    const { id, workspace }: Run = JSON.parse((await queue()).stdout);
    const put = (file: string, value: unknown) => writeFileSync(join(workspace, file), JSON.stringify(value));
    put("findings", items);
    put("draft", { event: "COMMENT", body: "Reviewed the API.", why: "No blockers." });
    put("resume", true);
    put("finish", "");
    const page = await (await browserContext(t)).newPage();
    page.setDefaultTimeout(7000);
    const open = async () => page.goto((await cli("open", "--print")).stdout.trim());
    await open();
    const show = (): Promise<Run> => read("show", id);
    return { page, open, show, put, workspace };
  }
  return { home, root, cli, start, queue };
}

test("fork and unverifiable PRs never reach Workspace setup, including Start", async (t) => {
  const { home, root, cli, queue } = setup(t);
  const { id } = JSON.parse((await queue("--paused")).stdout);
  const gh = join(home, "gh");
  writeFileSync(gh, `#!/bin/sh\necho '{"head":{"repo":{"full_name":"fork/lib"}}}'\n`);
  await assert.rejects(cli("start", id), /Refusing fork/);
  await cli("remove", id);
  await assert.rejects(queue(), /Refusing fork/);
  await assert.rejects(queue("--paused"), /Refusing fork/);
  await assert.rejects(queue("--allow-fork"), /unknown option/i);
  writeFileSync(gh, `#!/bin/sh\necho '{"head":{"repo":null}}'\n`);
  await assert.rejects(queue(), /unverifiable/);
  const side = { repo: { full_name: "Other/Lib" } };
  const valid = { number: 42, base: side, head: side };
  for (const change of [
    { base: { repo: { full_name: "wrong/lib" } } },
    { number: 43 },
    { number: undefined },
    { base: undefined },
    { head: { repo: { full_name: "fork/lib" } } },
  ]) {
    writeFileSync(gh, `#!/bin/sh\necho '${JSON.stringify({ ...valid, ...change })}'\n`);
    await assert.rejects(queue("--paused"), /unverifiable PR: other\/lib#42/);
    await assert.rejects(queue(), /unverifiable PR: other\/lib#42/);
  }
  assert.ok(!existsSync(root));
});

test("rejects invalid Findings and fails after two unsuccessful repairs", async (t) => {
  for (const change of [
    { rank: 4 },
    { location: { path: "file", line: 0 } },
    { draftComment: " " },
    { body: "" },
    { recommendation: { action: "keep" } },
    { id: "F2" },
  ])
    assert.throws(() => findings.parse([{ ...first, ...change }, second]));
  const { page, show } = await setup(t).start([first, first]);
  await page
    .getByText(/Finding IDs must be unique/)
    .first()
    .waitFor();
  const run = await show();
  assert.equal(run.status, "failed");
  assert.match(
    readFileSync(join(run.workspace, run.folder!, run.step, "TRANSCRIPT.md"), "utf8"),
    /Repair 1.*Repair 2/s,
  );
});

test("batch refinement reopens the review and only a separate approval posts kept comments", async (t) => {
  const { start, cli, queue } = setup(t);
  const { page, open, show, put, workspace } = await start([second, first]);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByText("Review Findings").waitFor();
  const original = await show();
  await cli("stop");
  await open();
  const groups = page.getByRole("group", { name: /^F\d+:/ });
  await groups.first().getByText("api.yaml:8-10 (LEFT)").waitFor();
  await groups.first().getByLabel("Ask or refine").fill("Which clients?");
  await groups.last().getByLabel("Ask or refine").fill("Explain naming.");
  put("findings", [{ ...first, body: "Breaks mobile clients" }, second]);
  await button("Ask or refine").click();
  await page.getByText("Breaks mobile clients", { exact: true }).waitFor();
  const revised = await show();
  assert.equal(revised.sessionId, original.sessionId);
  assert.notEqual(revised.folder, original.folder);
  assert.match(revised.steps[0]!.prompt, /F1: Which clients\?\n\nF2: Explain naming\./);
  assert.ok(existsSync(join(workspace, original.folder!, "inspect/HANDOFF.md")));
  const stale = await page.request.post(new URL(`/findings/${original.id}`, page.url()).href, {
    data: {
      generation: original.generation,
      items: [
        { id: "F1", action: "drop" },
        { id: "F2", action: "drop" },
      ],
    },
  });
  assert.equal(stale.status(), 409);
  await button("Draft 1 kept").click();
  await button("Approve (1)").waitFor();
  const preview = await show();
  assert.equal(preview.steps.length, 1);
  assert.equal(preview.batch?.items.length, 1);
  const item = preview.batch!.items[0]!;
  assert.equal(item.sourceFinding, "F1");
  assert.equal(item.content, first.draftComment);
  assert.equal(item.target.locator, "other/lib#42");
  assert.deepEqual(item.location, first.location);
  assert.equal(item.commit, preview.startingSha);
  put("report", { status: "done", produced: [], posted: [{ id: "F1", url: `${pr}#discussion_r1` }], missing: [] });
  await button("Approve (1)").click();
  await page.getByText("Run 1: done").waitFor();
  const done = await show();
  assert.notEqual(done.sessionId, original.sessionId);
  assert.doesNotMatch(done.steps[1]!.prompt, /Rename this/);
  const priorUrl = `${pr}#discussion_r1`;
  put("findings", [{ ...first, priorUrl }]);
  const next: Run = JSON.parse((await queue()).stdout);
  const prompt = next.steps[0]!.prompt;
  for (const file of ["FINDINGS.json", "DECISIONS.json"])
    assert.ok(prompt.includes(`${revised.folder}/inspect/${file}`));
  assert.match(prompt, /priorUrl/);
  assert.deepEqual(previousPosts(next), [
    { id: "F1", outcome: "posted", kind: "comment", url: priorUrl },
    { id: "F2", outcome: "dropped" },
  ]);
  await page.getByRole("link", { name: "Previous comment" }).waitFor();
  assert.equal((await show()).findings?.[0]?.priorUrl, priorUrl);
});

function previousPosts(run: Run) {
  const file = `.factory/runs/${run.runId}/prior/inspect/POSTED.json`;
  assert.ok(run.steps[0]!.prompt.includes(file));
  return JSON.parse(readFileSync(join(run.workspace, file), "utf8"));
}

test("refining away all Findings leaves no settled posting outcomes", async (t) => {
  const { start, queue } = setup(t);
  const { page, put } = await start([first, second]);
  await page.getByRole("group", { name: /^F1:/ }).getByLabel("Ask or refine").fill("Still applicable?");
  put("findings", []);
  await page.getByRole("button", { name: "Ask or refine", exact: true }).click();
  await page.getByText("Run 1: done").waitFor();
  assert.deepEqual(previousPosts(JSON.parse((await queue()).stdout)), []);
});

test("dropping the last Finding advances to the next Step without re-running review", async (t) => {
  const { page, show } = await setup(t, "/my-code-review", [{ kind: "step", name: "next", prompt: "/next" }]).start([
    first,
  ]);
  await page.getByLabel("Drop", { exact: true }).check();
  await page.getByRole("button", { name: "Continue without posting" }).click();
  await page.getByText("Run 1: done").waitFor();
  const run = await show();
  assert.deepEqual(
    run.steps.map((s) => [s.name, s.status]),
    [
      ["inspect", "done"],
      ["next", "done"],
    ],
  );
  assert.deepEqual(run.steps[0]!.selections, [{ id: "F1", action: "drop" }]);
});

const submitReview = [
  { kind: "step", name: "compose", prompt: "/draft-review" },
  { kind: "gate", name: "publish", action: "submit-review" },
];

const receipt = { id: "review", url: `${pr}#pullrequestreview-1` };
const submitted = { status: "done", produced: [], posted: [receipt], missing: [] };

function stubReview(home: string, run: Run, state: string, overrides = {}) {
  const side = { repo: { full_name: "other/lib" } };
  const pull = { number: 42, state: "open", base: side, head: { ...side, sha: run.startingSha } };
  const review = { id: 1, user: { id: 7 }, commit_id: run.startingSha, state, ...overrides };
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
case "$4" in
  --host) echo https ;;
  */pulls/42/comments) echo '[[{"id":7}],[{"id":8,"in_reply_to_id":7,"body":"Fixed"}]]' ;;
  */comments|*/reviews) echo '[[]]' ;;
  user) echo '{"id":7}' ;;
  repos/other/lib/pulls/42) echo '${JSON.stringify(pull)}' ;;
  repos/other/lib/pulls/42/reviews/1) echo '${JSON.stringify(review)}' ;;
  *) exit 1 ;;
esac
`,
  );
}

test("settled findings become one review with an overridable verdict and pinned inline comments", async (t) => {
  const { home, start, cli, queue } = setup(t, "/oas-review", submitReview);
  const draftComment = "    first line\n    second line\n";
  const { page, show, put, open } = await start([
    { ...first, draftComment },
    second,
    { ...second, id: "F3", draftComment: "Dropped" },
  ]);
  await page.getByRole("group", { name: /^F2:/ }).getByLabel("Keep").check();
  put("draft", { event: "COMMENT", body: "    example", why: "No blockers." });
  await page.getByRole("button", { name: "Draft review (2 kept)" }).click();
  await page.getByLabel("Review action").waitFor();
  const preview = await show();
  const item = preview.batch!.items[0]!;
  assert.equal(item.content, "    example\n\nRename this.");
  assert.equal(item.commit, preview.startingSha);
  assert.deepEqual(item.review?.comments, [
    { path: "api.yaml", line: 10, start_line: 8, side: "LEFT", start_side: "LEFT", body: draftComment },
  ]);
  assert.doesNotMatch(preview.steps[1]!.prompt, /Dropped/);
  await cli("stop");
  await open();
  assert.deepEqual((await show()).batch?.items[0], item);
  await page.getByLabel("Review action").selectOption("REQUEST_CHANGES");
  const submit = page.getByRole("button", { name: "Submit review: Request changes" });
  await submit.click();
  await page
    .getByRole("article")
    .filter({ has: submit })
    .getByRole("alert")
    .filter({ hasText: /closed or changed/ })
    .waitFor();
  stubReview(home, preview, "CHANGES_REQUESTED");
  put("report", submitted);
  await submit.click();
  await page.getByText("Run 1: done").waitFor();
  const done = await show();
  assert.equal(done.batch?.posted.length, 1);
  assert.match(done.steps[2]!.prompt, /"event":"REQUEST_CHANGES"/);
  assert.match(done.steps[2]!.prompt, /repos\/other\/lib\/pulls\/42\/reviews/);
  const next: Run = JSON.parse((await queue()).stdout);
  const discussion = JSON.parse(
    readFileSync(join(next.workspace, ".factory/runs", next.runId, "COMMENTS.json"), "utf8"),
  );
  assert.deepEqual(discussion["pulls/42/comments"], [{ id: 7 }, { id: 8, in_reply_to_id: 7, body: "Fixed" }]);
  assert.deepEqual(previousPosts(next), [
    { id: "F1", outcome: "posted", kind: "review", url: receipt.url },
    { id: "F2", outcome: "posted", kind: "review", url: receipt.url },
    { id: "F3", outcome: "dropped" },
  ]);
});

test("skipping a bundled review does not mark kept Findings as posted", async (t) => {
  const { start, queue } = setup(t, "/oas-review", submitReview);
  const { page } = await start([first]);
  await page.getByRole("button", { name: "Draft review (1 kept)" }).click();
  await page.getByLabel("Include", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Skip posting" }).click();
  await page.getByText("Run 1: done").waitFor();
  assert.deepEqual(previousPosts(JSON.parse((await queue()).stdout)), [{ id: "F1", outcome: "skipped" }]);
});

test("a mismatched review needs a verified receipt before reconciliation can complete", async (t) => {
  const { home, start } = setup(t, "/oas-review", submitReview);
  const { page, show, put } = await start([]);
  const submit = page.getByRole("button", { name: "Submit review: Comment" });
  await submit.waitFor();
  stubReview(home, await show(), "APPROVED");
  put("report", submitted);
  await submit.click();
  await page.getByText(/Confirm uncertain posts/).waitFor();
  const run = await show();
  assert.equal(run.batch?.phase, "reconcile");
  assert.deepEqual(run.batch.posted, []);
  const reconcile = () =>
    page.request.post(new URL(`/gate/${run.id}`, page.url()).href, {
      data: { generation: run.generation, action: "reconcile", items: [{ ...receipt, include: false }] },
    });
  for (const mismatch of [{ user: { id: 8 } }, { commit_id: "b".repeat(40) }, { id: 2 }]) {
    stubReview(home, run, "COMMENTED", mismatch);
    assert.equal((await reconcile()).status(), 400);
  }
  stubReview(home, run, "COMMENTED");
  assert.equal((await reconcile()).status(), 201);
  await page.getByText("Run 1: done").waitFor();
  assert.deepEqual((await show()).batch?.posted, [receipt]);
});

for (const items of [[], [second]]) {
  test(`draft a review when ${items.length ? "all findings are dropped" : "clean"}`, async (t) => {
    const { page, show } = await setup(t, "/oas-review", submitReview).start(items);
    if (items.length) await page.getByRole("button", { name: "Draft review (0 kept)" }).click();
    await page.getByLabel("Review action").selectOption("APPROVE");
    await page.getByRole("button", { name: "Submit review: Approve" }).waitFor();
    const item = (await show()).batch!.items[0]!;
    assert.equal(item.content, "Reviewed the API.");
    assert.deepEqual(item.review?.comments, []);
    await page.getByLabel("Include", { exact: true }).uncheck();
    await page.getByRole("button", { name: "Skip posting" }).click();
    await page.getByText("Run 1: done").waitFor();
    assert.deepEqual((await show()).batch?.posted, []);
  });

  test(`no posts when ${items.length ? "all Findings are dropped" : "the review is clean"}`, async (t) => {
    const { page, show } = await setup(t, "/my-code-review").start(items);
    if (items.length) await page.getByRole("button", { name: "Continue without posting" }).click();
    await page.getByText("Run 1: done").waitFor();
    const run = await show();
    assert.equal(run.steps.length, 1);
    assert.ok(!existsSync(join(run.workspace, run.folder!, run.step, "DRAFT.json")));
  });
}
