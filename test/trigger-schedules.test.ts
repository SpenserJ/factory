import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import test from "node:test";
import { rule, pull, waiting, epoch, implementation, leaf, searches } from "./trigger-fixture.ts";

const everyMinute = { cron: "* * * * *", timeZone: "UTC" };

test("a scheduled take-all claims every eligible issue across pages", async (t) => {
  const { enable, get, time, respond, activations } = searches(t);
  enable({ next: { ...implementation, source: everyMinute, take: "all" } });
  await get("triggers");
  respond([[leaf(3)], [leaf(2), leaf(4)]]);
  time(60);
  const [batch] = await activations(1);
  assert.deepEqual(
    batch?.items?.map((item) => item.selection),
    [2, 3, 4],
  );
  for (const item of batch!.items!) {
    assert.equal(item.claim?.state, "verified");
    assert.equal((await get("show", item.task!)).params.issue, `example/app#${item.selection}`);
  }
});

test("a failed scheduled wait can retry only after its successor settles", async (t) => {
  const { enable, time, get, file, inspect, cli, activations } = searches(t);
  enable({ next: { ...waiting, source: everyMinute } });
  await get("triggers");
  writeFileSync(file("failure"), "HTTP/2.0 401 Unauthorized\r\n\r\n{}");
  time(60);
  const [failed] = await activations(1);
  assert.equal(failed?.result, "failed");
  unlinkSync(file("failure"));
  time(120);
  const [, active] = await inspect((list) => list[1]?.poll?.result === "empty");
  await assert.rejects(cli("triggers", "retry", failed.id), /other scheduled Activation/);
  await get("triggers", "cancel", active!.id);
  await get("triggers", "retry", failed.id);
  await inspect(([a]) => a?.id === failed.id && a.poll?.result === "empty");
});

test("confirming an older Claim verifies ownership without overlapping a scheduled wait", async (t) => {
  const { enable, time, respond, get, cli, activations, inspect } = searches(t);
  enable({ next: { ...implementation, selection: "wait-for-one", source: everyMinute } });
  respond([[leaf(2)]], {}, { 2: { offline: true } });
  await get("triggers");
  time(60);
  const [failed] = await activations(1);
  assert.equal(failed?.items?.[0]?.claim?.state, "uncertain");
  time(120);
  const [, active] = await inspect((list) => list[1]?.poll?.result === "empty");
  await assert.rejects(cli("triggers", "confirm", failed.id), /Ownership verified/);
  const [verified] = (await get("triggers")).activations;
  assert.equal(verified.items[0].claim.state, "verified");
  assert.equal(verified.result, "failed");
  await get("triggers", "cancel", active!.id);
  await get("triggers", "retry", failed.id);
  assert.equal((await activations(2))[0]?.result, "accepted");
});

test("scheduled history expires old failures but retains unresolved Claims across restart", async (t) => {
  const { enable, time, respond, get, file, cli, activations, inspect } = searches(t);
  enable({ next: { ...implementation, source: everyMinute } });
  respond([[leaf(2)]], {}, { 2: { offline: true } });
  await get("triggers");
  time(60);
  const [failed] = await activations(1);
  assert.equal(failed?.items?.[0]?.claim?.state, "uncertain");
  await cli("stop");
  const path = file("schedules.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  for (let i = 2; i <= 101; i++)
    state.activations.push({ ...failed, items: undefined, id: crypto.randomUUID(), scheduledAt: epoch + i * 60000 });
  state.schedules.next.nextCheck = epoch + 102 * 60000;
  writeFileSync(path, JSON.stringify(state));
  respond([[]]);
  time(102 * 60);
  const list = await inspect((items) => items.at(-1)?.result === "empty");
  assert.equal(list.length, 101);
  assert.equal(list[1]?.scheduledAt, epoch + 3 * 60000);
  await cli("stop");
  assert.deepEqual((await get("triggers")).activations, list);
  await get("triggers", "reject", failed.items[0].id);
  assert.deepEqual((await get("triggers")).activations, list.slice(1));
});

test("daily cron starts at the next match and restores only the latest missed occurrence", async (t) => {
  const { enable, time, get, respond, activations, cli, scans } = searches(t);
  enable({ morning: { ...rule, source: { cron: "0 3 * * *", timeZone: "America/New_York" }, take: "all" } });
  const day = 86400;
  const initial = await get("triggers");
  assert.deepEqual(initial.activations, []);
  assert.equal(initial.schedules.morning.nextCheck, epoch + day * 1000);
  await cli("stop");
  respond([[pull(1), pull(2)]]);
  time(3 * day + 15);
  const [a] = await activations(1);
  assert.equal(a?.scheduledAt, epoch + 3 * day * 1000);
  assert.equal(a.sourceRun, undefined);
  assert.equal(a.result, "accepted");
  assert.equal(a.items?.length, 2);
  for (const item of a.items!)
    assert.equal((await get("show", item.task!)).params.change, `other/lib#${item.selection}`);
  await cli("stop");
  const restored = await get("triggers");
  assert.equal(restored.schedules.morning.nextCheck, epoch + 4 * day * 1000);
  assert.deepEqual(restored.activations, [a]);
  assert.equal(scans(), 1);
});

test("every other hour fires without CLI traffic and a slow scan gets one fresh catch-up", async (t) => {
  const { enable, time, get, file, scans, respond, activations } = searches(t);
  enable({ next: { ...rule, source: { cron: "0 */2 * * *", timeZone: "UTC" } } });
  const tick = 7200;
  assert.equal((await get("triggers")).schedules.next.nextCheck, epoch + tick * 1000);
  writeFileSync(file("hold-list"), "");
  time(tick);
  await t.waitFor(() => assert.ok(existsSync(file("reads")) && scans() === 1));
  time(4 * tick);
  assert.equal((await get("triggers")).activations.length, 1);
  assert.equal(scans(), 1);
  respond([[pull(9), pull(8), pull(7)]]);
  unlinkSync(file("hold-list"));
  const [first, second] = await activations(2);
  assert.equal(first?.scheduledAt, epoch + tick * 1000);
  assert.equal(first.result, "empty");
  assert.equal(second?.scheduledAt, epoch + 4 * tick * 1000);
  assert.equal(second.items?.length, 1);
  assert.equal((await get("show", second.task!)).params.change, "other/lib#7");
  assert.equal(scans(), 2);
});

test("a scheduled take-two queues only the two oldest eligible PRs", async (t) => {
  const { enable, time, get, respond, activations } = searches(t);
  enable({ next: { ...rule, take: 2, source: everyMinute } });
  await get("triggers");
  respond([[pull(9), pull(8), pull(7)]]);
  time(60);
  const [batch] = await activations(1);
  assert.deepEqual(
    batch?.items?.map((item) => item.selection),
    [7, 8],
  );
  for (const item of batch!.items!)
    assert.equal((await get("show", item.task!)).params.change, `other/lib#${item.selection}`);
});

test("cron resolves gaps to the jump and repeated times to the first occurrence only", async (t) => {
  const { enable, time, get, activations, scans } = searches(t);
  const at = (iso: string) => time((Date.parse(iso) - epoch) / 1000);
  const zone = "America/New_York";
  at("2027-03-14T06:59Z");
  enable({ next: { ...rule, source: { cron: "15,45 2 * * SUN", timeZone: zone } } });
  const jump = Date.parse("2027-03-14T07:00Z");
  assert.equal((await get("triggers")).schedules.next.nextCheck, jump);
  at("2027-03-14T07:00Z");
  assert.equal((await activations(1))[0]?.scheduledAt, jump);
  enable({ next: { ...rule, source: { cron: "15,45 1 * NOV *", timeZone: zone } } });
  await get("triggers");
  at("2027-11-07T05:15Z");
  assert.equal((await activations(2))[1]?.scheduledAt, Date.parse("2027-11-07T05:15Z"));
  at("2027-11-07T05:45Z");
  assert.equal((await activations(3))[2]?.scheduledAt, Date.parse("2027-11-07T05:45Z"));
  at("2027-11-07T06:45Z");
  assert.equal((await get("triggers")).schedules.next.nextCheck, Date.parse("2027-11-08T06:15Z"));
  assert.equal(scans(), 3);
});

test("scheduled waits absorb ticks across edits and restarts without moving their poll", async (t) => {
  const { enable, time, get, cli, inspect, scans, respond, activations } = searches(t);
  const next = { ...waiting, intervalSeconds: 150, source: everyMinute };
  enable({ next });
  await get("triggers");
  time(60);
  const [first] = await inspect(([a]) => a?.poll?.result === "empty");
  await cli("stop");
  enable({ next: { ...next, target: { ...rule.target, inputs: { scope: "new" } } } });
  time(180);
  const state = await get("triggers");
  assert.deepEqual(state.activations, [first]);
  assert.equal(first?.poll?.nextCheck, epoch + 210000);
  assert.equal(state.schedules.next.nextCheck, epoch + 240000);
  assert.equal(scans(), 1);
  respond([[pull(1)]]);
  time(210);
  const [queued] = await activations(1);
  assert.equal((await get("show", queued!.task!)).params.scope, "full");
  time(240);
  await inspect((list) => list[1]?.poll?.result === "empty");
  enable({});
  const list = await activations(2);
  assert.equal(list[1]?.result, "cancelled");
  assert.equal(list[1]?.rule.target.inputs.scope, "new");
  assert.equal(list[0]?.result, "accepted");
  time(600);
  enable({ next });
  const resumed = await get("triggers");
  assert.deepEqual(resumed.activations, list);
  assert.equal(resumed.schedules.next.nextCheck, epoch + 660000);
  time(660);
  await inspect((items) => items[2]?.poll?.result === "empty");
  enable({ next: { ...next, enabled: false } });
  assert.equal((await activations(3))[2]?.result, "cancelled");
  assert.deepEqual((await get("triggers")).schedules, {});
});

test("a scheduled issue batch honors retry backoff before catching up", async (t) => {
  const { enable, get, time, inspect, respond, file, activations } = searches(t);
  enable({ next: { ...implementation, source: { cron: "* * * * *" }, take: 2 } });
  assert.equal((await get("triggers")).schedules.next.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  respond([[leaf(2)]], {}, { 2: { unavailable: true } });
  time(60);
  await inspect(([a]) => a?.items?.[0]?.nextCheck === epoch + 180000);
  time(120);
  assert.equal((await get("triggers")).activations.length, 1);
  respond([[leaf(2), leaf(3)]]);
  time(180);
  const list = await activations(2);
  assert.deepEqual(
    list.map((a) => a.scheduledAt),
    [epoch + 60000, epoch + 180000],
  );
  for (const [index, a] of list.entries()) {
    const item = a.items?.[0];
    assert.equal(item?.result, "accepted");
    assert.equal((await get("show", item.task!)).params.issue, `example/app#${index + 2}`);
  }
  assert.equal(readFileSync(file("reads"), "utf8").match(/-X POST/g)?.length, 2);
});
