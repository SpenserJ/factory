import { waitFor } from "./wait-for.ts";
import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import type { Activation } from "../shared/index.ts";
import { dev } from "./fixture.ts";
import { review, rule, pipelines, pull, setup, waiting, epoch, searches } from "./trigger-fixture.ts";
import { defined } from "../shared/defined.ts";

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
  const accepted = defined(list.find((a) => a.sourceRun === first.runId));
  assert.equal(accepted.selection, 2);
  assert.deepEqual((await get("show", defined(accepted.task))).params, {
    change: "other/lib#2",
    scope: "full",
    style: "brief",
  });
  const pending = defined(list.find((a) => a.sourceRun === second.runId));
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
  const run = await get("show", defined(accepted?.task));
  assert.equal(run.params.style, undefined);
  assert.doesNotMatch(run.inputs.brief, /long/);
});

test("cancelling during a shared read leaves the later completion eligible for the same PR", async (t) => {
  const { start, done, file, respond, get, scans, inspect } = searches(t);
  respond([[pull(3)]]);
  writeFileSync(file("hold-list"), "");
  const first = await start();
  await done(first.id);
  await waitFor(() => assert.equal(scans(), 1));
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
  await waitFor(async () => assert.equal((await read("show", blocked.id)).poll?.result, "unknown"));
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
  await waitFor(async () => {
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

test("cancelling a waiting search leaves the competing blocker Wait alone", async (t) => {
  const { start, configure, file, get, read, inspect } = searches(t);
  const hold = { kind: "wait", condition: "issue-unblocked", intervalSeconds: 5 };
  configure({ ...pipelines, blocked: { ...dev, items: [hold, ...dev.items] } }, {}, undefined, {
    next: waiting,
    once: rule,
  });
  writeFileSync(file("unknown"), "");
  const source = await start();
  const blocked = await get("queue", "blocked", "app#2", "--workspace", source.workspace);
  const [a] = await inspect(([a, once]) => a?.poll?.result === "empty" && once?.result === "empty");
  assert.ok(a);
  await get("triggers", "cancel", a.id);
  assert.equal((await read("triggers")).activations[0].result, "cancelled");
  assert.equal((await read("show", blocked.id)).status, "wait");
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
  await get("triggers", "retry", defined(failed).id);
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
