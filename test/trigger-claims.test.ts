import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev } from "./fixture.ts";
import { setup, epoch, implementation, leaf, searches } from "./trigger-fixture.ts";
import { defined } from "../shared/defined.ts";

test("competing issue searches share a listing, skip non-leaves, reservations and stale assignments", async (t) => {
  const { configure, start, get, finish, respond, activations, home } = setup(t);
  const next = { ...implementation, selection: "wait-for-one" };
  configure({ dev, other: dev }, {}, undefined, { first: next, second: next });
  const paused = await get("queue", "--paused", "dev", "app#2");
  await get("queue", "--paused", "other", "app#13");
  respond(
    [
      [leaf(14), { ...leaf(13), parent_issue_url: "https://api.github.com/repos/Example/App/issues/42" }],
      [
        leaf(1),
        leaf(2),
        { ...leaf(3), labels: ["ready-for-agent", "Spec"] },
        { ...leaf(4), sub_issues_summary: { total: 1, completed: 0 } },
        { ...leaf(5), sub_issues_summary: { total: 2, completed: 2 } },
        { ...leaf(6), sub_issues_summary: undefined },
        { ...leaf(7), issue_dependencies_summary: {} },
        { ...leaf(8), issue_dependencies_summary: { blocked_by: 1 } },
        { ...leaf(9), assignees: [{ login: "me" }] },
        leaf(10),
        leaf(11),
        leaf(12),
      ],
    ],
    {},
    {
      10: { sub_issues_summary: { total: 1 } },
      11: { assignees: [{ login: "someone" }] },
      12: { labels: ["ready-for-agent", "spec"] },
    },
  );
  finish();
  await start();
  const list = await activations(2);
  assert.deepEqual(
    list.map((a) => a.selection),
    [13, 14],
  );
  for (const a of list) {
    assert.equal(a.result, "accepted");
    assert.equal(a.items?.[0]?.claim?.state, "verified");
    assert.equal((await get("show", defined(a.task))).params.issue, `example/app#${a.selection}`);
  }
  assert.ok((await get("list")).some((task: { id: string }) => task.id === paused.id));
  const reads = readFileSync(join(home, "reads"), "utf8");
  assert.equal(reads.match(/issues\?/g)?.length, 1);
  assert.equal(reads.match(/-X POST/g)?.length, 2);
});

test("empty wait, unknown counts and verified transient failures survive restart without substituting", async (t) => {
  const { start, inspect, enable, time, respond, cli, file, activations } = searches(t);
  enable({ next: { ...implementation, label: "go", selection: "wait-for-one" } });
  await start();
  await inspect(([a]) => a?.poll?.result === "empty");
  const issue = { ...leaf(2), labels: ["go"] };
  respond([[{ ...issue, sub_issues_summary: {} }]]);
  time(60);
  await inspect(([a]) => a?.poll?.result === "error");
  respond([[issue]], {}, { 2: { unavailable: true } });
  time(180);
  await inspect(([a]) => a?.items?.[0]?.nextCheck === epoch + 300000);
  await cli("stop");
  respond([[issue, { ...leaf(3), labels: ["go"] }]]);
  time(300);
  const [a] = await activations(1);
  assert.equal(a?.selection, 2);
  assert.equal(a.result, "accepted");
  assert.equal(readFileSync(file("reads"), "utf8").match(/-X POST/g)?.length, 1);
  await assert.rejects(cli("triggers", "release", a.id), /unavailable/);
});

test("malformed issue listings and rechecks back off before assigning", async (t) => {
  const { start, inspect, enable, time, respond, file, activations } = searches(t);
  enable({ next: { ...implementation, selection: "wait-for-one" } });
  respond([[{}]]);
  await start();
  await inspect(([a]) => a?.poll?.result === "error" && a.poll.nextCheck === epoch + 120000);
  respond([[leaf(2)]], {}, { 2: { labels: null } });
  time(120);
  await inspect(([a]) => a?.items?.[0]?.nextCheck === epoch + 240000);
  assert.doesNotMatch(readFileSync(file("reads"), "utf8"), /-X POST/);
  respond([[leaf(2)]]);
  time(240);
  const [a] = await activations(1);
  assert.equal(a?.result, "accepted");
});

test("a rejected assignment can retry without resolving ownership, unlike a co-assignee race", async (t) => {
  const { start, finish, enable, respond, cli, home, activations, get } = setup(t);
  enable({ next: { ...implementation, take: 2 } });
  const pages = [[leaf(2), leaf(3)]];
  respond(pages, {}, { 2: { rejectStatus: 422 }, 3: { race: true } });
  finish();
  await start();
  const [a] = await activations(1);
  const [rejected, raced] = defined(a?.items);
  assert.equal(rejected?.claim, undefined);
  assert.match(rejected?.error ?? "", /422/);
  assert.equal(raced?.claim?.state, "uncertain");
  await assert.rejects(cli("triggers", "release", raced.id), /Invalid action/);
  await assert.rejects(cli("triggers", "confirm", raced.id), /Expected only/);
  await get("triggers", "reject", raced.id);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "assigned-3"), "utf8")), [{ login: "other" }, { login: "Me" }]);
  respond(pages);
  await get("triggers", "retry", defined(a).id);
  const [retried] = await activations(1);
  assert.deepEqual(
    retried?.items?.map((i) => i.result),
    ["accepted", "skipped"],
  );
  assert.doesNotMatch(readFileSync(join(home, "reads"), "utf8"), /-X DELETE/);
});

test("removal during assignment preserves the cancellation and ownership error", async (t) => {
  const { start, finish, enable, respond, home, until, get } = setup(t);
  enable({ next: implementation });
  respond([[leaf(2)]], {}, { 2: { interrupt: true } });
  finish();
  await start();
  await until(async () => existsSync(join(home, "assigned-2")), Boolean);
  enable({});
  const item = await until(
    async () => (await get("triggers")).activations[0].items[0],
    (item) => item.claim.state === "uncertain",
  );
  assert.equal(item.result, "skipped");
  assert.match(item.error, /Trigger disabled or removed; Confirm or reject assignment:/);
});

test("interrupted assignment requires confirmation; rejection never writes and neither item is replaced", async (t) => {
  const { start, finish, enable, respond, cli, home, until, activations, get } = setup(t);
  enable({ next: { ...implementation, take: 2 } });
  const pages = [[leaf(2), leaf(3), leaf(4)]];
  respond(pages, {}, { 2: { interrupt: true }, 3: { offline: true } });
  finish();
  await start();
  await until(async () => existsSync(join(home, "assigned-2")), Boolean);
  await cli("stop");
  const [a] = await activations(1);
  const [first, second] = defined(a?.items);
  assert.equal(first?.claim?.state, "uncertain");
  assert.equal(second?.claim?.state, "uncertain");
  await assert.rejects(cli("triggers", "retry", defined(a).id), /ownership/);
  await get("triggers", "reject", second.id);
  await get("triggers", "confirm", first.id);
  const [resolved] = await activations(1);
  assert.deepEqual(
    resolved?.items?.map((i) => i.result),
    ["accepted", "skipped"],
  );
  assert.equal((await get("list")).length, 2);
  assert.equal(readFileSync(join(home, "reads"), "utf8").match(/-X /g)?.length, 2);
});

test("a throttled assignment retries only that batch item and rechecks ownership", async (t) => {
  const { start, inspect, enable, respond, time, file, activations } = searches(t);
  enable({ next: { ...implementation, take: 2 } });
  const pages = [[leaf(2), leaf(3), leaf(4)]];
  respond(pages, {}, { 2: { throttled: true } });
  await start();
  await inspect(([a]) => a?.items?.[0]?.nextCheck === epoch + 300000 && a.items[1]?.result === "accepted");
  respond(pages, {}, { 2: { assignees: [{ login: "me" }] } });
  time(300);
  const [a] = await activations(1);
  assert.deepEqual(
    a?.items?.map((i) => [i.selection, i.result]),
    [
      [2, "skipped"],
      [3, "accepted"],
    ],
  );
  assert.equal(readFileSync(file("reads"), "utf8").match(/-X POST/g)?.length, 2);
});

test("take all retains verified failures for retry and targeted release after removal", async (t) => {
  const { start, finish, enable, respond, home, activations, get, cli } = setup(t);
  enable({ next: { ...implementation, take: "all" } });
  respond([[leaf(2), leaf(3)]], {}, { 3: { offline: true } });
  writeFileSync(join(home, "fail-create"), "");
  finish();
  await start();
  const [a] = await activations(1);
  const [first, second] = defined(a?.items);
  assert.equal(first?.claim?.state, "verified");
  assert.match(defined(first.error), /clone refused/);
  unlinkSync(join(home, "fail-create"));
  await get("triggers", "retry", defined(a).id);
  const [retried] = await activations(1);
  assert.equal(retried?.items?.[0]?.task, first.id);
  await assert.rejects(cli("triggers", "release", first.id), /Claim unavailable/);
  assert.doesNotMatch(readFileSync(join(home, "reads"), "utf8"), /-X DELETE/);
  enable({});
  assert.equal((await get("triggers")).activations[0].result, "cancelled");
  await get("triggers", "confirm", defined(second).id);
  enable({ next: implementation });
  await cli("stop");
  const file = join(home, "assigned-3");
  writeFileSync(file, JSON.stringify([{ login: "Me" }, { login: "other" }]));
  const released = await get("triggers", "release", defined(second).id);
  assert.equal(released.items[1].claim.state, "released");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [{ login: "other" }]);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "assigned-2"), "utf8")), [{ login: "Me" }]);
  assert.equal((await get("list")).length, 2);
});

test("interrupted dev kickoff reconciles the accepted paused Task without another assignment", async (t) => {
  const { start, finish, enable, respond, home, activations, get, cli, until } = setup(t);
  enable({ next: implementation });
  respond([[leaf(2), leaf(3)]]);
  writeFileSync(join(home, "hold-create-session"), "");
  finish();
  await start();
  const pending = await until<{ id: string } | undefined>(
    async () =>
      (await get("list")).find((task: { params: { issue: string } }) => task.params.issue === "example/app#2"),
    Boolean,
  );
  assert.ok(pending);
  assert.equal((await get("triggers")).activations[0].result, "pending");
  await cli("stop");
  const [a] = await activations(1);
  assert.equal(a?.result, "accepted");
  assert.equal(a.task, pending.id);
  assert.equal((await get("list")).length, 2);
  assert.equal(readFileSync(join(home, "reads"), "utf8").match(/-X POST/g)?.length, 1);
  await assert.rejects(cli("triggers", "release", a.id), /unavailable/);
});
