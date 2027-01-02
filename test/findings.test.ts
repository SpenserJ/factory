import { waitFor } from "./wait-for.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { browserContext } from "./browser.ts";
import type { Run } from "../shared/index.ts";
import { first, pr, reviewPipeline, second } from "./findings.ts";
import { daemonRequest, fixture } from "./fixture.ts";
import { defined } from "../shared/defined.ts";

function setup(t: TestContext, following: object[] = []) {
  const { read, home, configure, cli, suite, request } = fixture(t);
  const { root } = suite();
  configure(reviewPipeline("/oas-review", following));
  const queue = (...args: string[]) => cli("queue", ...args, "review", pr);
  async function start(items: object[]) {
    const { id, workspace }: Run = JSON.parse((await queue()).stdout);
    const put = (file: string, value: unknown) => writeFileSync(join(workspace, file), JSON.stringify(value));
    put("findings", items);
    put("draft", { event: "COMMENT", body: "Reviewed the API.", why: "No blockers." });
    put("resume", true);
    put("finish", "");
    const show = (): Promise<Run> => read("show", id);
    async function until(ready: (run: Run) => boolean) {
      let run = await show();
      await waitFor(
        async () => {
          run = await show();
          assert.ok(ready(run), `Waiting for review, got ${run.status}: ${run.error ?? ""}`);
        },
        { timeout: 7000, interval: 25 },
      );
      return run;
    }
    async function select(items: object[]) {
      const { generation } = await until((run) => !!run.findings);
      await request("POST", `/findings/${id}`, { generation, items });
    }
    const preview = () => until((run) => run.batch?.phase === "preview");
    const done = () => until((run) => run.status === "done");
    async function submit(include: boolean, event = "COMMENT") {
      const { generation } = await preview();
      await request("POST", `/gate/${id}`, {
        generation,
        action: "approve",
        items: [{ id: "review", include, event }],
      });
    }
    return { show, put, workspace, until, select, preview, submit, done };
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

test("batch refinement reopens the review and only a separate approval posts kept comments", async (t) => {
  const { start, cli, queue, home } = setup(t);
  const { show, put, workspace } = await start([second, first]);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(7000);
  const open = async () => page.goto((await cli("open", "--print")).stdout.trim());
  await open();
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
  assert.match(defined(revised.steps[0]).prompt, /F1: Which clients\?\n\nF2: Explain naming\./);
  assert.ok(existsSync(join(workspace, defined(original.folder), "inspect/HANDOFF.md")));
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
  assert.ok(!existsSync(join(home, "posting-session")));
  assert.equal(preview.steps.length, 1);
  assert.equal(preview.batch?.items.length, 1);
  const item = defined(preview.batch.items[0]);
  assert.equal(item.sourceFinding, "F1");
  assert.equal(item.content, first.draftComment);
  assert.equal(item.target.locator, "other/lib#42");
  assert.deepEqual(item.location, first.location);
  assert.equal(item.commit, preview.startingSha);
  put("report", { status: "done", produced: [], posted: [{ id: "F1", url: `${pr}#discussion_r1` }], missing: [] });
  await button("Approve (1)").click();
  await page.getByText("Run 1: done").waitFor();
  const done = await show();
  assert.ok(existsSync(join(home, "posting-session")));
  assert.notEqual(done.sessionId, original.sessionId);
  assert.doesNotMatch(defined(done.steps[1]).prompt, /Rename this/);
  const priorUrl = `${pr}#discussion_r1`;
  put("findings", [{ ...first, priorUrl }]);
  const next: Run = JSON.parse((await queue()).stdout);
  const prompt = defined(next.steps[0]).prompt;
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
  assert.ok(defined(run.steps[0]).prompt.includes(file));
  return JSON.parse(readFileSync(join(run.workspace, file), "utf8"));
}

test("refining away all Findings leaves no settled posting outcomes", async (t) => {
  const { start, queue } = setup(t);
  const { select, put, until, done } = await start([first, second]);
  await until((run) => !!run.findings);
  put("findings", []);
  await select([
    { id: "F1", action: "ask", note: "Still applicable?" },
    { id: "F2", action: "drop" },
  ]);
  await done();
  assert.deepEqual(previousPosts(JSON.parse((await queue()).stdout)), []);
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
  const { home, start, cli, queue } = setup(t, submitReview);
  const draftComment = "    first line\n    second line\n";
  const {
    select,
    show,
    put,
    preview: draft,
    submit,
    done: completed,
  } = await start([{ ...first, draftComment }, second, { ...second, id: "F3", draftComment: "Dropped" }]);
  put("draft", { event: "COMMENT", body: "    example", why: "No blockers." });
  await select([
    { id: "F1", action: "keep" },
    { id: "F2", action: "keep" },
    { id: "F3", action: "drop" },
  ]);
  const preview = await draft();
  const item = defined(preview.batch?.items[0]);
  assert.equal(item.content, "    example\n\nRename this.");
  assert.equal(item.commit, preview.startingSha);
  assert.deepEqual(item.review?.comments, [
    { path: "api.yaml", line: 10, start_line: 8, side: "LEFT", start_side: "LEFT", body: draftComment },
  ]);
  assert.doesNotMatch(defined(preview.steps[1]).prompt, /Dropped/);
  const hunks = `/review-hunks/${preview.id}/${preview.runId}/${preview.generation}`;
  const gh = join(home, "gh");
  const original = readFileSync(gh);
  const patch = "@@ -1 +1 @@\n-old\n+new\n@@ -8,3 +8 @@\n-first\n-second\n-third\n+replacement";
  writeFileSync(
    gh,
    `#!/bin/sh
case "$4" in
  repos/other/lib/pulls/42) echo '${preview.startingSha}' ;;
  repos/other/lib/pulls/42/files*) printf '%s' '${JSON.stringify([[{ filename: "api.yaml", patch }]])}' ;;
  *) exit 1 ;;
esac
`,
  );
  assert.deepEqual(await (await daemonRequest(home, "GET", hunks)).json(), [patch.slice(patch.indexOf("@@ -8"))]);
  writeFileSync(gh, "#!/bin/sh\necho changed\n");
  assert.equal((await daemonRequest(home, "GET", hunks)).status, 409);
  writeFileSync(gh, original);
  await cli("stop");
  assert.deepEqual((await show()).batch?.items[0], item);
  await assert.rejects(submit(true, "REQUEST_CHANGES"), /closed or changed/);
  stubReview(home, preview, "CHANGES_REQUESTED");
  put("report", submitted);
  await submit(true, "REQUEST_CHANGES");
  const done = await completed();
  assert.equal(done.batch?.posted.length, 1);
  assert.match(defined(done.steps[2]).prompt, /"event":"REQUEST_CHANGES"/);
  assert.match(defined(done.steps[2]).prompt, /repos\/other\/lib\/pulls\/42\/reviews/);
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
  const { start, queue } = setup(t, submitReview);
  const { select, submit, done } = await start([first]);
  await select([{ id: "F1", action: "keep" }]);
  await submit(false);
  await done();
  assert.deepEqual(previousPosts(JSON.parse((await queue()).stdout)), [{ id: "F1", outcome: "skipped" }]);
});

test("a mismatched review needs a verified receipt before reconciliation can complete", async (t) => {
  const { home, start } = setup(t, submitReview);
  const { preview, submit, until, done, put } = await start([]);
  stubReview(home, await preview(), "APPROVED");
  put("report", submitted);
  await submit(true);
  const run = await until((run) => run.batch?.phase === "reconcile");
  assert.equal(run.batch?.phase, "reconcile");
  assert.deepEqual(run.batch.posted, []);
  const reconcile = () =>
    daemonRequest(home, "POST", `/gate/${run.id}`, {
      generation: run.generation,
      action: "reconcile",
      items: [{ ...receipt, include: false }],
    });
  for (const mismatch of [{ user: { id: 8 } }, { commit_id: "b".repeat(40) }, { id: 2 }]) {
    stubReview(home, run, "COMMENTED", mismatch);
    assert.equal((await reconcile()).status, 400);
  }
  stubReview(home, run, "COMMENTED");
  assert.equal((await reconcile()).status, 201);
  assert.deepEqual((await done()).batch?.posted, [receipt]);
});

for (const items of [[], [second]]) {
  test(`draft a review when ${items.length ? "all findings are dropped" : "clean"}`, async (t) => {
    const { select, preview, submit, done } = await setup(t, submitReview).start(items);
    if (items.length) await select([{ id: "F2", action: "drop" }]);
    const item = defined((await preview()).batch?.items[0]);
    assert.equal(item.content, "Reviewed the API.");
    assert.deepEqual(item.review?.comments, []);
    await submit(false, "APPROVE");
    assert.deepEqual((await done()).batch?.posted, []);
  });
}
