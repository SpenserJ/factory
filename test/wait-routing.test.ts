import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { parseConfig } from "../shared/index.ts";
import { dev } from "./fixture.ts";
import { head, mergeWait } from "./wait-fixture.ts";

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
