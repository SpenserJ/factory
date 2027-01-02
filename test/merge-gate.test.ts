import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { test } from "vitest";
import { daemonRequest, dev } from "./fixture.ts";
import { mergeWait, gate, head, readyWait } from "./wait-fixture.ts";
import { defined } from "../shared/defined.ts";

test("polled feedback withdraws a ready Merge Gate until the reaction completes", async (t) => {
  const { queue, until, time, path, approve, calls } = readyWait(t);
  const { id } = await queue("app#1");
  const ready = await until(id, (r) => r.status === "gate");
  writeFileSync(path("general"), '[[{"id":12}]]');
  time(60);
  await until(id, (r) => r.status === "wait" && !!r.hold?.pending?.length);
  await assert.rejects(approve(ready), /no longer pending/);
  time(65);
  await until(id, (r) => r.status === "gate" && r.step === "respond.1");
  assert.deepEqual(calls(), []);
});

test("readiness and merge action require each other, not an observation Wait", async (t) => {
  const { configure, queue, wait, expectDaemonDiagnostic } = mergeWait(t);
  expectDaemonDiagnostic(/dev: ready-to-merge must be immediately followed by a merge Gate/);
  for (const items of [[gate], [wait, gate], [{ ...wait, condition: "ready-to-merge" }]]) {
    configure({ dev: { ...dev, items: [...dev.items, ...items] } });
    await assert.rejects(queue("app#1"), /immediately followed by a merge Gate/);
  }
});

test("readiness shows all blockers and advisory threads, resumes and merges the approved head once", async (t) => {
  const { cli, queue, until, readiness, time, calls, approve } = readyWait(t);
  readiness(head, true);
  const { id } = await queue("app#1");
  const blocked = await until(id, (r) => r.poll?.result === "blocked");
  assert.deepEqual(blocked.poll?.blockers, [
    "Merge status: BLOCKED",
    "Required approvals",
    "lint: PENDING",
    "test: FAILURE",
  ]);
  await assert.rejects(approve(blocked), /no longer pending/);
  await cli("stop");
  readiness();
  time(60);
  const ready = await until(id, (r) => r.status === "gate");
  assert.equal(ready.poll?.readiness?.threads.length, 1);
  assert.deepEqual(calls(), []);
  await approve(ready);
  const done = await until(id, (r) => r.status === "done");
  assert.equal(done.sessionId, blocked.sessionId);
  await assert.rejects(approve(ready), /no longer pending/);
  assert.deepEqual(calls(), [`pr merge https://github.com/example/app/pull/12 --squash --match-head-commit ${head}`]);
});

test("an optional failure on a clean PR holds Merge and dispatches its reaction without waiting a poll interval", async (t) => {
  const { queue, readiness, until, emit, calls, time } = readyWait(t);
  readiness(head, false, true, "ERROR");
  const { id } = await queue("app#1");
  const blocked = await until(id, (r) => r.poll?.result === "blocked");
  assert.deepEqual(blocked.poll?.blockers, ["lint: ERROR", "test: FAILURE"]);
  assert.equal(blocked.step, "repair.1");
  assert.match(defined(blocked.steps[1]).prompt, /fix-ci\/SKILL.md/);
  assert.ok(defined(blocked.steps[1]).prompt.includes(JSON.stringify([`${head}:lint`, `${head}:test`])));
  await emit(id, "check:123", "ci-failed");
  await until(id, (r) => r.poll?.result === "blocked");
  readiness();
  time(60);
  await until(id, (r) => r.status === "gate" && r.step === "repair.1");
  assert.deepEqual(calls(), []);
});

test("revalidate on approval, withdraw for reactions and recognize external merge at a restored Gate", async (t) => {
  const { cli, queue, until, readiness, time, emit, calls, approve, state } = readyWait(t);
  const { id } = await queue("app#1");
  const first = await until(id, (r) => r.status === "gate");
  readiness("b".repeat(40));
  await assert.rejects(approve(first), /Merge readiness changed/);
  const second = await until(id, (r) => r.status === "gate" && r.generation !== first.generation);
  await assert.rejects(approve(first), /no longer pending/);
  await emit(id, "feedback");
  await assert.rejects(approve(second), /no longer pending/);
  time(5);
  await until(id, (r) => r.status === "gate" && r.step === "respond.1");
  await cli("stop");
  state("merged");
  time(65);
  await until(id, (r) => r.status === "done");
  assert.deepEqual(calls(), []);
});

test("Merge returns the advanced Run and rejects repeated approval", async (t) => {
  const { home, queue, until } = readyWait(t);
  const { id } = await queue("app#1");
  const { runId, generation } = await until(id, (r) => r.status === "gate");
  const approve = () => daemonRequest(home, "POST", `/merge/${id}/${runId}/${generation}`);
  const response = await approve();
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.runId, runId);
  assert.equal(result.status, "done");
  const stale = await approve();
  assert.equal(stale.status, 409);
  assert.equal(await stale.json(), "Merge Gate no longer pending");
});

test("merge errors need human action and Retry never reuses approval", async (t) => {
  const { queue, path, until, calls, approve, cli, state } = readyWait(t);
  writeFileSync(path("reject"), "");
  const { id } = await queue("app#1");
  await assert.rejects(approve(await until(id, (r) => r.status === "gate")), /merge denied/);
  assert.match(defined((await until(id, (r) => r.status === "failed")).error), /merge denied/);
  await cli("retry", id);
  const again = await until(id, (r) => r.status === "gate");
  state("merged");
  await approve(again);
  await until(id, (r) => r.status === "done");
  assert.equal(calls().length, 1);
});

test("stopping the daemon during approval keeps the Merge Gate for restart", async (t) => {
  const { queue, path, until, calls, approve, cli } = readyWait(t);
  writeFileSync(path("slow"), "");
  const { id } = await queue("app#1");
  const pending = approve(await until(id, (r) => r.status === "gate")).catch(() => {});
  await until(id, () => calls().length === 1);
  await cli("stop");
  await pending;
  rmSync(path("slow"));
  const restored = await until(id, (r) => r.status === "gate");
  assert.equal(restored.error, undefined);
  await approve(restored);
  await until(id, (r) => r.status === "done");
  assert.equal(calls().length, 2);
});

test("a CI notification repolls a ready Merge Gate without withdrawing it", async (t) => {
  const { queue, until, emit, readiness } = readyWait(t);
  const { id } = await queue("app#1");
  const ready = await until(id, (r) => r.status === "gate");
  await emit(id, "check:1", "ci-failed");
  const kept = await until(id, () => true);
  assert.equal(kept.status, "gate");
  assert.equal(kept.generation, ready.generation);
  readiness(head, false, true);
  await emit(id, "check:2", "ci-failed");
  const repair = await until(id, (r) => r.step === "repair.1");
  assert.ok(defined(repair.steps[1]).prompt.includes(`${head}:test`));
});
