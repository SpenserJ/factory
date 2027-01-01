import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Activation } from "../shared/index.ts";
import { dev } from "./fixture.ts";
import { review, rule, pipelines, pull, setup, waiting, epoch, searches } from "./trigger-fixture.ts";

const opinion = (state: string, login = "me") => ({ state, user: { login } });

test("two successes share a due scan after restart, oldest wins and keeps its target defaults", async (t) => {
  const { start, inspect, scans, cli, get, configure, respond, time } = searches(t);
  const first = await start();
  await inspect(([a]) => a?.poll?.nextCheck === epoch + 60000);
  const edited = { ...waiting, target: { ...rule.target, inputs: { scope: "new" } } };
  const params = { ...review.params, style: { type: "string", default: "long" } };
  configure({ dev, review: { ...pipelines.review, params } }, {}, undefined, { next: edited });
  const second = await start();
  await inspect((list) => list.length === 2 && list.every((a) => a.poll?.result === "empty"));
  assert.equal(scans(), 2);
  await cli("stop");
  respond([[pull(1), pull(2)]], {}, { 1: { ...pull(1), state: "closed" } });
  time(59);
  assert.equal((await get("triggers")).activations.length, 2);
  assert.equal(scans(), 2);
  time(60);
  const list = await inspect(
    (items) => items.some((a) => a.poll?.nextCheck === epoch + 120000) && items.some((a) => a.result === "accepted"),
  );
  assert.equal(scans(), 3);
  const accepted = list.find((a) => a.sourceRun === first.runId)!;
  assert.equal(accepted.selection, 2);
  assert.deepEqual((await get("show", accepted.task!)).params, {
    change: "other/lib#2",
    scope: "full",
    style: "brief",
  });
  const pending = list.find((a) => a.sourceRun === second.runId)!;
  assert.equal(pending.result, "pending");
  assert.equal(pending.rule.target.inputs.scope, "new");
  assert.equal((await get("triggers", "cancel", pending.id)).result, "cancelled");
  await assert.rejects(cli("triggers", "cancel", accepted.id), /cannot be changed/);
  time(120);
  await cli("stop");
  assert.equal((await get("list")).length, 2);
  assert.equal(scans(), 3);
});

test("a waiting Trigger does not acquire a new optional default after restart", async (t) => {
  const { configure, start, inspect, cli, respond, time, get } = searches(t);
  const configureStyle = (value?: string) => {
    const params = { ...review.params, style: { type: "string", required: false, default: value } };
    configure({ dev, review: { ...pipelines.review, params } }, {}, undefined, { next: waiting });
  };
  configureStyle();
  await start();
  await inspect(([a]) => a?.poll?.result === "empty");
  await cli("stop");
  configureStyle("long");
  respond([[pull(1)]]);
  time(60);
  const [accepted] = await inspect(([a]) => a?.result === "accepted");
  const run = await get("show", accepted!.task!);
  assert.equal(run.params.style, undefined);
  assert.doesNotMatch(run.inputs.brief, /long/);
});

test("cancelling during a shared read leaves the later completion eligible for the same PR", async (t) => {
  const { start, done, file, respond, get, scans, inspect } = searches(t);
  respond([[pull(3)]]);
  writeFileSync(file("hold-list"), "");
  const first = await start();
  await done(first.id);
  await t.waitFor(() => assert.equal(scans(), 1));
  const second = await start();
  await done(second.id);
  const pending = await inspect((list) => list.length === 2);
  const older = pending.find((a) => a.sourceRun === first.runId);
  assert.ok(older);
  assert.equal((await get("triggers", "cancel", older.id)).result, "cancelled");
  unlinkSync(file("hold-list"));
  const settled = await inspect((list) => list.some((a) => a.result === "accepted"));
  assert.equal(settled.find((a) => a.sourceRun === second.runId)?.selection, 3);
  assert.equal(settled.find((a) => a.id === older.id)?.result, "cancelled");
  assert.equal(scans(), 1);
  assert.equal((await get("list")).length, 2);
});

test("a blocker Wait resumes independently while search honors retry guidance and unknown reads", async (t) => {
  const { start, inspect, configure, file, time, done, read, respond, get, cli } = searches(t);
  const hold = { kind: "wait", condition: "issue-unblocked", intervalSeconds: 5 };
  configure({ ...pipelines, blocked: { ...dev, items: [hold, ...dev.items] } }, {}, undefined, {
    next: { ...waiting, intervalSeconds: 7 },
  });
  writeFileSync(file("unknown"), "");
  writeFileSync(file("failure"), "HTTP/2.0 429 Too Many Requests\r\nRetry-After: 30\r\n\r\n{}");
  const source = await start();
  await done(source.id);
  const [initial] = await inspect(([a]) => a?.poll?.result === "error");
  assert.equal(initial?.poll?.nextCheck, epoch + 30000);
  assert.ok(initial?.error);
  const blocked = await get("queue", "blocked", "app#2", "--workspace", source.workspace);
  await t.waitFor(async () => assert.equal((await read("show", blocked.id)).poll?.result, "unknown"));
  assert.equal((await read("show", blocked.id)).sessionId, "");
  unlinkSync(file("unknown"));
  unlinkSync(file("failure"));
  time(5);
  await done(blocked.id);
  await cli("stop");
  respond([[pull(1)]], {}, { 1: {} });
  time(30);
  const [unknown] = await inspect(([a]) => a?.poll?.failures === 2);
  assert.equal(unknown?.selection, 1);
  assert.equal(unknown?.poll?.nextCheck, epoch + 58000);
  assert.equal((await get("list")).length, 2);
  respond([[pull(1)]]);
  time(58);
  await inspect(([a]) => a?.result === "accepted");
  assert.equal((await get("list")).length, 3);
});

test("a temporary configuration error backs off and recovers without manual retry", async (t) => {
  const { start, inspect, enable, time, read, respond } = searches(t);
  const source = await start();
  await inspect(([a]) => a?.poll?.result === "empty");
  enable({ next: { ...waiting, intervalSeconds: 0 } });
  time(60);
  await t.waitFor(async () => {
    const [a] = (await read("show", source.id)).activations;
    assert.equal(a.result, "pending");
    assert.equal(a.poll.result, "error");
    assert.equal(a.poll.nextCheck, epoch + 180000);
    assert.match(a.error, /configuration/);
  });
  enable({ next: waiting });
  respond([[pull(1)]]);
  time(180);
  await inspect(([a]) => a?.result === "accepted");
});

test("removing a failed Trigger preserves the failure reason and prevents retry", async (t) => {
  const { start, inspect, enable, file, cli } = searches(t);
  writeFileSync(file("failure"), "HTTP/2.0 401 Unauthorized\r\n\r\n{}");
  await start();
  const [failed] = await inspect(([a]) => a?.result === "failed");
  assert.ok(failed?.error);
  enable({});
  const [cancelled] = await inspect(([a]) => a?.result === "cancelled");
  assert.ok(cancelled?.error?.includes(failed.error));
  enable({ next: waiting });
  await assert.rejects(cli("triggers", "retry", failed.id), /cannot be changed/);
});

test("permanent failures require retry; disabling and removing cancel without resurrection", async (t) => {
  const { start, inspect, enable, get, cli, file, time, scans } = searches(t);
  writeFileSync(file("failure"), "HTTP/2.0 401 Unauthorized\r\n\r\n{}");
  await start();
  const [failed] = await inspect(([a]) => a?.result === "failed");
  unlinkSync(file("failure"));
  await get("triggers", "retry", failed!.id);
  await inspect(([a]) => a?.poll?.result === "empty");
  enable({ next: { ...waiting, enabled: false } });
  await inspect(([a]) => a?.result === "cancelled");
  enable({ next: waiting });
  await start();
  await inspect((list) => list.some((a) => a.poll?.result === "empty"));
  enable({});
  await inspect((list) => list.length === 2 && list.every((a) => a.result === "cancelled"));
  enable({ next: waiting });
  await cli("stop");
  time(100);
  assert.ok((await get("triggers")).activations.every((a: Activation) => a.result === "cancelled"));
  assert.equal(scans(), 2);
});

test("a pending PR that closes leaves the previously accepted Task intact", async (t) => {
  const { enable, respond, start, inspect, time, activations } = searches(t);
  enable({ next: { ...rule, take: 2 } });
  const pages = [[pull(1), pull(2)]];
  respond(pages, {}, { 2: { status: 503 } });
  await start();
  const [pending] = await inspect(([a]) => !!a?.items?.[1]?.nextCheck);
  assert.equal(pending?.result, "pending");
  const accepted = pending.items?.[0]?.task;
  assert.ok(accepted);
  respond(pages, {}, { 2: { ...pull(2), state: "closed" } });
  time(300);
  const [done] = await activations(1);
  assert.equal(done?.result, "accepted");
  assert.equal(done.items?.[0]?.task, accepted);
  assert.equal(done.items?.[1]?.result, "skipped");
});

test("take all finishes empty or queues every distinct eligible PR across pages", async (t) => {
  const { enable, finish, start, respond, activations, get } = setup(t);
  enable({ next: { ...rule, take: "all" } });
  finish();
  respond([[]]);
  await start();
  const [empty] = await activations(1);
  assert.equal(empty?.result, "empty");
  assert.deepEqual(empty.items, []);
  respond(
    [
      [{ ...pull(7), title: "x,HTTP/1.1 200 y" }, pull(4), pull(3), pull(6), pull(5)],
      [pull(1), pull(3), pull(2)],
    ],
    { 2: [[opinion("APPROVED")]] },
  );
  await start();
  const batch = (await activations(2)).find((a) => a.id !== empty.id);
  assert.deepEqual(
    batch?.items?.map((i) => [i.selection, i.result]),
    [
      [1, "accepted"],
      [3, "accepted"],
      [4, "accepted"],
      [5, "accepted"],
      [6, "accepted"],
      [7, "accepted"],
    ],
  );
  assert.equal((await get("list")).length, 7);
});

test("unknown eligibility holds the scan before freezing a short batch", async (t) => {
  const { enable, finish, start, respond, activations, get } = setup(t);
  enable({ next: { ...rule, take: 5 } });
  finish();
  const pages = [[pull(1), pull(2), pull(3)]];
  respond(pages, { 2: [[{ message: "unknown" }]] });
  await start();
  const [failed] = await activations(1);
  assert.equal(failed?.result, "failed");
  assert.equal(failed.items, undefined);
  assert.equal((await get("list")).length, 1);
  respond(pages, {}, { 1: pull(4), 2: { ...pull(2), draft: true } });
  await get("triggers", "retry", failed.id);
  const [batch] = await activations(1);
  assert.deepEqual(
    batch?.items?.map((i) => i.result),
    ["failed", "skipped", "accepted"],
  );
  assert.match(batch?.items?.[0]?.error ?? "", /Expected PR #1/);
  respond(pages, {}, { 1: { ...pull(1), state: "closed" } });
  await get("triggers", "retry", failed.id);
  const [resolved] = await activations(1);
  assert.deepEqual(
    resolved?.items?.map((i) => i.result),
    ["skipped", "skipped", "accepted"],
  );
});

test("selection survives a connection failure and honors Retry-After across restart", async (t) => {
  const { finish, start, respond, activations, cli, time, read, until, home } = setup(t);
  const pages = [[pull(1), pull(2)]];
  const current = async (): Promise<Activation> => (await read("triggers")).activations[0];
  time(0);
  respond(pages, { 1: { error: "error connecting to api.github.com" } });
  finish();
  await start();
  const offline = await until(current, (a) => !!a?.error);
  assert.equal(offline.result, "pending");
  assert.equal(offline.items, undefined);
  assert.equal(offline.nextCheck, 1800000120000);
  respond(pages, { 1: { status: 503 } });
  time(120);
  const delayed = await until(current, (a) => a.failures === 2);
  assert.equal(delayed.nextCheck, 1800000420000);
  assert.equal(delayed.items, undefined);
  await cli("stop");
  respond(pages);
  time(419);
  assert.deepEqual(await current(), delayed);
  assert.equal(readFileSync(join(home, "reads"), "utf8").match(/pulls\?state/g)?.length, 2);
  time(420);
  const [complete] = await activations(1);
  assert.equal(complete?.result, "accepted");
  assert.equal(complete.selection, 1);
  assert.equal(complete.error, undefined);
});

test("two failures in five items retry independently without seven starts", async (t) => {
  const { enable, finish, start, respond, activations, get, cli, time, home, read, until } = setup(t);
  time(0);
  enable({ next: { ...rule, take: 5 } });
  const pages = [
    [pull(7), pull(6), pull(4)],
    [pull(3), pull(2), pull(1), pull(5)],
  ];
  respond(pages, {}, { 2: { status: 503 }, 4: { status: 422 } });
  finish();
  await start();
  const current = async (): Promise<Activation> => (await read("triggers")).activations[0];
  const batch = await until(current, (a) => a?.items?.[4]?.result === "accepted");
  assert.deepEqual(
    batch.items?.map((i) => [i.selection, i.result]),
    [
      [1, "accepted"],
      [2, "pending"],
      [3, "accepted"],
      [4, "failed"],
      [5, "accepted"],
    ],
  );
  assert.equal(batch.items?.[1]?.nextCheck, 1800000300000);
  assert.match(batch.items?.[3]?.error ?? "", /422/);
  await cli("stop");
  respond(pages);
  enable({ next: { ...rule, take: "all" } });
  assert.deepEqual(await current(), batch);
  await get("triggers", "retry", batch.id);
  const partial = await until(current, (a) => a.items?.[3]?.result === "accepted");
  assert.equal(partial.items?.[1]?.result, "pending");
  time(300);
  const [complete] = await activations(1);
  assert.equal(complete?.result, "accepted");
  assert.deepEqual(
    complete.items?.map((i) => i.task),
    batch.items?.map((i) => i.id),
  );
  await assert.rejects(cli("triggers", "retry", batch.id), /No failed work/);
  await cli("stop");
  assert.deepEqual(await current(), complete);
  const tasks = (await get("list")).filter((task: { pipeline: string }) => task.pipeline === "review");
  assert.equal(tasks.length, 5);
  assert.ok(tasks.every((task: { number: number }) => task.number === 1));
  assert.equal(readFileSync(join(home, "reads"), "utf8").match(/pulls\?state/g)?.length, 1);
});
