import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { parseConfig } from "../shared/index.ts";
import { dev } from "./fixture.ts";
import { head, mergeWait } from "./wait-fixture.ts";
import { browserContext } from "./browser.ts";

const direct = { event: "review-feedback", target: "implement", returnLimit: 1 };
const ci = {
  event: "ci-failed",
  returnLimit: 1,
  triage: {
    kind: "step",
    name: "diagnose",
    prompt: "/diagnose",
    routes: { code: { target: "implement", description: "Fix a reproducible failure." } },
  },
};
const code = { outcome: "code", reason: "Rounding regression", revision: head, evidence: "Expected 50 cents, got 49" };
const description = { outcome: "description", instructions: "Explain rounding in the PR" };
const fix = { outcome: "code", instructions: "Round half up" };
const reply = { id: "comment:1", decision: "Disagree", responsePlan: "Explain the existing guarantee", requests: [] };

function feedbackSetup(t: TestContext) {
  const context = setup(t);
  const { configure, wait, path } = context;
  const routes = { description: { target: "pr", description: "Edit PR text" }, ...ci.triage.routes };
  const feedback = { event: direct.event, returnLimit: 1, triage: { ...ci.triage, routes } };
  configure({
    dev: {
      ...dev,
      items: [
        { ...dev.items[0], onRevisit: "fresh" },
        { kind: "step", name: "check", prompt: "/check", routes: ci.triage.routes, returnLimit: 1 },
        { kind: "step", name: "pr", prompt: "/describe" },
        { ...wait, reactions: [feedback] },
      ],
    },
  });
  function comments(...ids: number[]) {
    writeFileSync(path("general"), JSON.stringify([ids.map((id) => ({ id, body: `Feedback ${id}` }))]));
  }
  return { ...context, comments };
}

test("mixed feedback survives restart and another return, with private notes delivered in forward order", async (t) => {
  const { queue, until, path, workspace, comments, time, put, cli, request } = feedbackSetup(t);
  const { id } = await queue("app#1");
  await until(id, (r) => !!r.poll);
  put("report", {
    plans: [
      reply,
      { id: "comment:2", decision: "Accept", responsePlan: "Confirm both changes", requests: [description, fix] },
    ],
  });
  put("hold-accepted", true);
  comments(1, 2);
  time(60);
  await until(id, () => existsSync(join(workspace, "accepted")));
  await cli("stop");
  renameSync(join(workspace, "hold-accepted"), join(workspace, "release"));
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  put("outcome-check", code);
  const started = await until(id, (r) => r.step === "implement" && "output" in r && r.output === "Working now");
  assert.match(started.steps[0]?.prompt ?? "", /Round half up/);
  assert.doesNotMatch(started.steps[0]?.prompt ?? "", /comment:1|Explain rounding|Confirm both changes/);
  assert.equal(started.routing?.returns.length, 1);
  assert.equal(started.routing?.returns[0]?.destination, "implement");
  assert.match(started.routing?.returns[0]?.evidence ?? "", /: comment:2$/);
  assert.deepEqual(started.routing?.returns[0]?.trigger?.ids, ["comment:1", "comment:2"]);
  assert.match(started.routing?.feedback?.[0]?.reason ?? "", /implement, pr/);
  assert.equal(started.routing?.bySource["wait.4.review-feedback"]?.remaining, 0);
  comments(1, 2, 3);
  put("report", {
    plans: [{ ...reply, id: "comment:3", noReply: true, decision: "Duplicate", responsePlan: "No reply needed" }],
  });
  renameSync(join(workspace, "pause"), join(workspace, "finish"));
  const gate = await until(id, (r) => !!r.batch?.replies);
  assert.deepEqual(
    gate.batch?.items.map((i) => i.id),
    ["comment:1"],
  );
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "approve",
    items: [{ id: reply.id, include: false }],
  });
  const done = await until(id, (r) => r.routing?.feedback?.length === 2 && !!r.poll);
  assert.deepEqual(
    done.routing?.returns.map((r) => r.source),
    ["wait.4.review-feedback", "check"],
  );
  assert.deepEqual(
    done.routing?.feedback?.flatMap((b) => b.items.map((i) => [i.id, i.state])),
    [
      ["comment:1", "skipped"],
      ["comment:2", "awaiting-publication"],
      ["comment:3", "no-reply"],
    ],
  );
  assert.doesNotMatch(done.steps[1]?.prompt ?? "", /Round half up|Explain rounding|Confirm both changes/);
  assert.match(done.steps[2]?.prompt ?? "", /Explain rounding in the PR/);
  assert.doesNotMatch(done.steps[2]?.prompt ?? "", /Round half up|Confirm both changes/);
  assert.deepEqual(
    done.routing?.feedback?.[0]?.items[1]?.requests.map((r) => r.delivered),
    [true, true],
  );
  assert.ok(!existsSync(path("writes")));
});

test("feedback triage rejects incomplete, duplicate and undeclared plans before charging a return", async (t) => {
  const { queue, until, comments, cli, put } = feedbackSetup(t);
  comments(1, 2);
  put("report", { plans: [reply] });
  const { id } = await queue("app#1");
  const failed = () => until(id, (r) => r.status === "failed");
  assert.match((await failed()).error ?? "", /Missing plans: comment:2/);
  put("report", { plans: [reply, reply] });
  await cli("retry", id);
  assert.match((await failed()).error ?? "", /duplicate decision/);
  put("report", { plans: [reply, { ...reply, id: "comment:2", requests: [fix, fix] }] });
  await cli("retry", id);
  assert.match((await failed()).error ?? "", /Duplicate outcome for comment:2: code/);
  put("report", { plans: [reply, { ...reply, id: "comment:2", requests: [{ ...fix, outcome: "other" }] }] });
  await cli("retry", id);
  const rejected = await failed();
  assert.match(rejected.error ?? "", /Undeclared outcome/);
  assert.equal(rejected.routing?.returns.length, 0);
  assert.equal(rejected.routing?.feedback, undefined);
});

for (const edit of [true, false]) {
  test(`${edit ? "description" : "reply"}-only feedback never revisits implementation`, async (t) => {
    const { queue, until, comments, path, put } = feedbackSetup(t);
    comments(1);
    put("report", { plans: [edit ? { ...reply, decision: "Accept", requests: [description] } : reply] });
    const { id } = await queue("app#1");
    const done = await until(id, (r) => !!r.routing?.feedback?.length && (edit ? !!r.poll : !!r.batch?.replies));
    assert.deepEqual(
      done.routing?.returns.map((r) => r.destination),
      edit ? ["pr"] : [],
    );
    assert.equal(done.steps[0]?.attempts.length, 0);
    assert.equal(done.routing?.feedback?.[0]?.items[0]?.state, edit ? "awaiting-publication" : "ready-for-response");
    if (edit) assert.match(done.steps[2]?.prompt ?? "", /Explain rounding in the PR/);
    assert.ok(!existsSync(path("writes")));
  });
}

test("edit a disagreement and skip another reply during pending CI; ignore the receipt after restart", async (t) => {
  const { queue, until, comments, put, path, cli, readiness, time } = feedbackSetup(t);
  readiness(head, true, false);
  comments(1, 2);
  put("report", { plans: [reply, { ...reply, id: "comment:2" }] });
  const url = "https://github.com/example/app/pull/12#issuecomment-31";
  writeFileSync(path("reply-result"), JSON.stringify({ id: 31, html_url: url }));
  const { id } = await queue("app#1");
  await until(id, (r) => !!r.batch?.replies);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(6000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page
    .getByText(/comment:1: github-pr-comment at example\/app#12/)
    .first()
    .waitFor();
  await page.getByLabel("Reply Markdown for comment:1").first().fill("The invariant already holds.");
  await page.getByLabel("Include").nth(1).uncheck();
  await page.getByRole("button", { name: "Approve (1)" }).click();
  const done = await until(id, (r) => r.status === "wait" && !!r.poll);
  assert.deepEqual(
    done.routing?.feedback?.[0]?.items.map((i) => [i.id, i.state, i.receipt]),
    [
      ["comment:1", "posted", url],
      ["comment:2", "skipped", undefined],
    ],
  );
  await page.close();
  await cli("stop");
  comments(1, 2, 31);
  readiness(head, true, true);
  time(60);
  const restarted = await until(id, (r) => !!r.poll && r.poll.nextCheck > (done.poll?.nextCheck ?? 0));
  assert.equal(restarted.routing?.feedback?.length, 1);
  assert.deepEqual(restarted.hold?.pending ?? [], []);
  assert.match(
    readFileSync(path("writes"), "utf8"),
    /^api --hostname github.com --method POST repos\/example\/app\/issues\/12\/comments -f body=The invariant already holds\.\n$/,
  );
});

for (const missing of [false, true])
  test(`reconcile a ${missing ? "missing" : "posted"} inline reply in the restarted browser Gate`, async (t) => {
    const { queue, until, put, path, request, cli } = feedbackSetup(t);
    const source = { id: 4, in_reply_to_id: 2 };
    writeFileSync(path("inline"), JSON.stringify([[source]]));
    put("report", { plans: [{ ...reply, id: "inline:4" }] });
    const { id } = await queue("app#1");
    const gate = await until(id, (r) => !!r.batch?.replies);
    await assert.rejects(
      request("POST", `/gate/${id}`, {
        generation: gate.generation,
        action: "approve",
        items: [{ id: "inline:4", include: true }],
      }),
    );
    await cli("stop");
    const page = await (await browserContext(t)).newPage();
    page.setDefaultTimeout(6000);
    await page.goto((await cli("open", "--print")).stdout.trim());
    const result = page.getByRole("combobox", { name: "Result" }).first();
    const url = "https://github.com/example/app/pull/12#discussion_r5";
    if (!missing)
      writeFileSync(
        path("inline"),
        JSON.stringify([[source, { id: 5, in_reply_to_id: 2, user: { id: 7 }, body: reply.responsePlan }]]),
      );
    await result.selectOption("missing");
    await page.getByRole("button", { name: "Return missing reply to approval" }).click();
    if (missing) {
      const approve = page.getByRole("button", { name: "Approve (1)" });
      await approve.waitFor();
      assert.equal(readFileSync(path("writes"), "utf8").trim().split("\n").length, 1);
      writeFileSync(path("reply-result"), JSON.stringify({ id: 5, html_url: url }));
      await approve.click();
    } else {
      await page
        .getByText(/matching reply exists/)
        .first()
        .waitFor();
      await result.selectOption("posted");
      await page.getByLabel("Posted URL").first().fill(url);
      await page.getByRole("button", { name: "Record completion" }).click();
    }
    const done = await until(id, (r) => !!r.poll);
    assert.equal(done.routing?.feedback?.[0]?.items[0]?.state, "posted");
    assert.deepEqual(done.hold?.pending ?? [], []);
    const writes = readFileSync(path("writes"), "utf8").trim().split("\n");
    assert.equal(writes.length, missing ? 2 : 1);
    for (const write of writes) assert.match(write, /pulls\/12\/comments\/2\/replies /);
  });

test("a merge during a batch preserves the first receipt and stops the second write", async (t) => {
  const { queue, until, put, comments, state, request, path } = feedbackSetup(t);
  comments(1, 2);
  put("report", { plans: [reply, { ...reply, id: "comment:2" }] });
  const { id } = await queue("app#1");
  const gate = await until(id, (r) => !!r.batch?.replies);
  writeFileSync(path("pending-write"), "");
  const posting = request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "approve",
    items: [
      { id: reply.id, include: true },
      { id: "comment:2", include: true },
    ],
  });
  await until(id, () => existsSync(path("writes")));
  state("merged");
  const url = "https://github.com/example/app/pull/12#issuecomment-31";
  writeFileSync(path("reply-result"), JSON.stringify({ id: 31, html_url: url }));
  renameSync(path("pending-write"), path("released"));
  await posting;
  const done = await until(id, (r) => r.status === "done");
  assert.equal(done.routing?.feedback?.[0]?.items[0]?.receipt, url);
  assert.equal(done.routing?.feedback?.[0]?.items[0]?.replyHalt, undefined);
  assert.equal(done.routing?.feedback?.[0]?.items[1]?.state, "ready-for-response");
  assert.match(done.routing?.feedback?.[0]?.items[1]?.replyHalt ?? "", /PR merged/);
  assert.equal(readFileSync(path("writes"), "utf8").trim().split("\n").length, 1);
});

for (const status of ["closed", "merged"])
  test(`halt replies when PR is ${status} after approval preview`, async (t) => {
    const { queue, until, put, comments, state, cli, path } = feedbackSetup(t);
    comments(1);
    put("report", { plans: [reply] });
    const { id } = await queue("app#1");
    const page = await (await browserContext(t)).newPage();
    page.setDefaultTimeout(6000);
    await page.goto((await cli("open", "--print")).stdout.trim());
    const approve = page.getByRole("button", { name: "Approve (1)" });
    await approve.waitFor();
    state(status);
    await approve.click();
    await until(id, (r) => r.status === (status === "merged" ? "done" : "failed"));
    await page
      .getByRole("alert")
      .filter({ hasText: `Reply not sent for comment:1 on example/app#12: PR ${status}` })
      .first()
      .waitFor();
    assert.ok(!existsSync(path("writes")));
  });

test("Wait rules require one behavior, positive event limits and earlier serial targets", () => {
  const parse = (...reactions: unknown[]) =>
    parseConfig({
      pipelines: { dev: { ...dev, items: [...dev.items, { kind: "wait", condition: "merged", reactions }] } },
    });
  parse(ci, direct);
  for (const invalid of [
    { event: ci.event },
    { ...ci, target: "implement" },
    { ...direct, step: dev.items[0] },
    { ...direct, target: "later" },
    { ...ci, returnLimit: 0 },
    { ...direct, returnLimit: undefined },
    { ...ci, triage: { ...ci.triage, routes: { fix: { target: "diagnose", description: "Fix" } } } },
  ])
    assert.throws(() => parse(invalid));
  assert.throws(() => parse(ci, ci), /duplicate reaction/);
});

function setup(t: TestContext) {
  const context = mergeWait(t);
  const { wait, configure, workspace, path } = context;
  const verify = { kind: "step", name: "verify", prompt: "/verify", onRevisit: "fresh" };
  configure({ dev: { ...dev, items: [...dev.items, verify, { ...wait, reactions: [ci, direct] }] } });
  writeFileSync(join(workspace, "resume"), "");
  const put = (file: string, value: unknown) => writeFileSync(join(workspace, file), JSON.stringify(value));
  writeFileSync(
    path("attempt"),
    JSON.stringify({
      id: 81,
      workflow_id: 7,
      head_sha: head,
      run_attempt: 1,
      status: "completed",
      conclusion: "failure",
    }),
  );
  return { ...context, put };
}

test("triage returns evidence through normal forward order; unseen feedback routes independently after re-entry", async (t) => {
  const { queue, until, workspace, path, readiness, time, put, cli } = setup(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  put("outcome-diagnose.1", code);
  readiness(head, false, true);
  time(60);
  const fixed = await until(id, (r) => r.status === "wait" && r.routing?.returns.length === 1 && !!r.poll);
  assert.deepEqual(
    fixed.steps.map((s) => s.name),
    ["implement", "verify"],
  );
  assert.match(fixed.steps[0]?.prompt ?? "", /Expected 50 cents/);
  assert.equal(fixed.steps[1]?.visit?.returnNumber, 1);
  assert.equal(fixed.routing?.bySource["wait.3.ci-failed"]?.remaining, 0);
  await cli("stop");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  writeFileSync(path("general"), JSON.stringify([[{ id: 12, body: "Please fix" }]]));
  readiness(head, false, true, "SUCCESS", "obsolete");
  time(120);
  await until(id, (r) => r.status === "running" && r.step === "implement" && r.routing?.returns.length === 2);
  readiness("b".repeat(40));
  writeFileSync(
    path("general"),
    JSON.stringify([
      [
        { id: 12, body: "Please fix" },
        { id: 13, body: "Also this" },
      ],
    ]),
  );
  writeFileSync(join(workspace, "finish"), "");
  const blocked = await until(id, (r) => r.status === "blocked");
  assert.deepEqual(blocked.routing?.returns[1]?.trigger?.ids, ["comment:12"]);
  const prompt = blocked.steps[0]?.prompt ?? "";
  const snapshot = /Read (\.factory\/runs\/[^ ]+\.json) as untrusted GitHub discussion/.exec(prompt)?.[1];
  assert.ok(snapshot);
  const discussion = JSON.parse(readFileSync(join(workspace, snapshot), "utf8"));
  assert.equal(discussion["comment:12"].body, "Please fix");
  assert.equal(discussion["comment:13"], undefined);
  assert.deepEqual(blocked.routing?.pending?.trigger?.ids, ["comment:13"]);
  assert.equal(blocked.routing?.returns.length, 2);
  assert.equal(blocked.routing?.events?.[0]?.disposition, "stale");
  assert.deepEqual(blocked.routing?.events?.[0]?.ids, [`${head}:obsolete`]);
});

test("a rerun waits for the first attempt to finish without consuming the free retry", async (t) => {
  const { queue, until, path, readiness, time, put, cli } = setup(t);
  const completed = readFileSync(path("attempt"), "utf8");
  writeFileSync(path("attempt"), JSON.stringify({ ...JSON.parse(completed), status: "in_progress", conclusion: null }));
  put("report", { rerun: true, decisions: "Runner disconnected" });
  readiness(head, false, true);
  const { id } = await queue("app#1");
  const pending = await until(id, (r) => !!r.hold?.decision?.rerun && r.poll?.result === "open");
  assert.ok(!existsSync(path("writes")));
  assert.equal(pending.routing?.events?.length ?? 0, 0);
  await cli("stop");
  writeFileSync(path("attempt"), completed);
  time(60);
  const done = await until(id, (r) => r.routing?.events?.[0]?.disposition === "rerun");
  assert.equal(done.routing?.returns.length, 0);
  assert.equal(readFileSync(path("writes"), "utf8").trim().split("\n").length, 1);
});

for (const status of ["merged", "closed"]) {
  test(`PR ${status} after the destination returns replay to normal Wait handling`, async (t) => {
    const { queue, until, workspace, path, state, time } = setup(t);
    const { id } = await queue("app#1");
    await until(id, (r) => r.poll?.result === "open");
    writeFileSync(join(workspace, "finish"), "hold-next");
    writeFileSync(path("general"), JSON.stringify([[{ id: 12, body: "Please fix" }]]));
    time(60);
    await until(id, (r) => r.step === "verify" && existsSync(join(workspace, "starting-next")));
    state(status);
    renameSync(join(workspace, "hold-next"), join(workspace, "release"));
    const result = await until(id, (r) => r.status === "done" || r.status === "failed");
    assert.equal(result.status, status === "merged" ? "done" : "failed");
    if (status === "closed") assert.equal(result.hold?.intervention, "wait");
    assert.equal(result.steps[1]?.status, "cancelled");
    assert.equal(result.routing?.returns.length, 1);
    assert.ok(!existsSync(path("writes")));
  });
}

test("a transient rerun is daemon-owned, free and remembered across restart and new checks", async (t) => {
  const { queue, until, path, readiness, time, put, cli, workspace } = setup(t);
  put("report", { rerun: true, decisions: "Runner disconnected" });
  readiness(head, false, true);
  const { id } = await queue("app#1");
  const rerun = await until(id, (r) => r.routing?.events?.[0]?.disposition === "rerun" && !!r.poll);
  assert.equal(rerun.routing?.returns.length, 0);
  assert.equal(rerun.routing?.bySource["wait.3.ci-failed"]?.remaining, 1);
  await cli("stop");
  renameSync(join(workspace, "report"), join(workspace, "reported"));
  readiness(head, false, true, "SUCCESS", "second");
  time(60);
  const again = await until(id, (r) => r.step === "diagnose.2" && r.status === "wait" && !!r.poll);
  assert.match(again.steps.at(-1)?.prompt ?? "", /Runner disconnected/);
  assert.deepEqual(readFileSync(path("writes"), "utf8").trim().split("\n"), [
    "api --hostname github.com --method POST repos/example/app/actions/runs/81/rerun-failed-jobs",
  ]);
});

test("a workflow batch survives an accepted return restart without consuming the next workflow", async (t) => {
  const { queue, until, workspace, readiness, put, cli } = setup(t);
  readiness(head, false, true, "SUCCESS", "unit", [
    { id: "integration", workflow: 7, run: 81 },
    { id: "lint-job", workflow: 8, run: 82 },
  ]);
  put("outcome-diagnose.1", code);
  writeFileSync(join(workspace, "hold-return"), "");
  const { id } = await queue("app#1");
  await until(id, () => existsSync(join(workspace, "accepted")));
  await cli("stop");
  renameSync(join(workspace, "hold-return"), join(workspace, "release"));
  const finished = await until(id, (r) => r.routing?.events?.[0]?.disposition === "handled" && !!r.poll);
  assert.equal(finished.routing?.returns.length, 1);
  assert.deepEqual(finished.routing?.returns[0]?.trigger?.ids, [`${head}:unit`, `${head}:integration`]);
  assert.deepEqual(finished.routing?.events?.[0]?.ids, [`${head}:lint-job`]);
});

test("a new head during triage discards the decision without a write or return", async (t) => {
  const { queue, until, path, readiness, time, put, workspace } = setup(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  put("outcome-diagnose.1", code);
  readiness(head, false, true);
  time(60);
  await until(id, (r) => r.step === "diagnose.1" && "output" in r && r.output === "/diagnose");
  readiness("b".repeat(40));
  writeFileSync(join(workspace, "finish"), "");
  const stale = await until(id, (r) => r.routing?.events?.[0]?.disposition === "stale");
  assert.equal(stale.routing?.returns.length, 0);
  assert.ok(!existsSync(path("writes")));
});

test("a restart during the GitHub write asks for reconciliation instead of repeating the rerun", async (t) => {
  const { queue, until, path, readiness, put, cli, workspace } = setup(t);
  put("report", { rerun: true, decisions: "Hosted runner unavailable" });
  writeFileSync(path("pending-write"), "");
  readiness(head, false, true);
  const { id } = await queue("app#1");
  await until(id, () => existsSync(path("writes")));
  await cli("stop");
  renameSync(path("pending-write"), path("released"));
  renameSync(join(workspace, "report"), join(workspace, "reported"));
  const recovered = await until(id, (r) => r.step === "diagnose.2" && r.status === "wait" && !!r.poll);
  assert.match(recovered.steps.at(-1)?.prompt ?? "", /Ask before proceeding/);
  assert.equal(readFileSync(path("writes"), "utf8").trim().split("\n").length, 1);
  assert.equal(recovered.routing?.returns.length, 0);
});

test("direct CI superseded while implementation starts returns to the Wait without a charge", async (t) => {
  const { queue, until, workspace, readiness, time, configure, wait } = setup(t);
  configure({
    dev: {
      ...dev,
      items: [
        { ...dev.items[0], onRevisit: "fresh" },
        { ...wait, reactions: [{ ...direct, event: "ci-failed" }] },
      ],
    },
  });
  const { id } = await queue("app#1");
  await until(id, (r) => !!r.poll);
  writeFileSync(join(workspace, "hold-next"), "");
  readiness(head, false, true);
  time(60);
  await until(id, () => existsSync(join(workspace, "starting-next")));
  readiness("c".repeat(40));
  renameSync(join(workspace, "hold-next"), join(workspace, "release"));
  const stale = await until(id, (r) => r.status === "wait" && r.routing?.events?.[0]?.disposition === "stale");
  assert.equal(stale.routing?.returns.length, 0);
  assert.equal(stale.routing?.bySource["wait.2.ci-failed"]?.remaining, 1);
});

test("merging while triage finishes suppresses the requested rerun", async (t) => {
  const { queue, until, path, readiness, put, workspace, state, time } = setup(t);
  const { id } = await queue("app#1");
  await until(id, (r) => !!r.poll);
  writeFileSync(join(workspace, "hold-next"), "");
  put("report", { rerun: true, decisions: "Runner disconnected" });
  readiness(head, false, true);
  time(60);
  await until(id, () => existsSync(join(workspace, "starting-next")));
  state("merged");
  renameSync(join(workspace, "hold-next"), join(workspace, "release"));
  await until(id, (r) => r.status === "done");
  assert.ok(!existsSync(path("writes")));
});
