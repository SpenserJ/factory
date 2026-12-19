import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Activation } from "../shared/index.ts";
import { dev, fixture } from "./fixture.ts";

const review = {
  ...dev,
  key: ["change"],
  brief: "{{.scope}} {{.change}} {{.style}}",
  params: { scope: { type: "string" }, change: { type: "pr" }, style: { type: "string", default: "brief" } },
};
const rule = {
  source: { pipeline: "dev", repo: "Example/App", inputs: { note: "ready" } },
  repo: "other/lib",
  target: { pipeline: "review", pr: "change", inputs: { scope: "full" } },
};
const pipelines = { dev, review: { ...review, repos: ["example/app", "{{.change}}"] } };
const url = (number: number) => `https://github.com/other/lib/pull/${number}`;
const pull = (number: number) => ({
  base: { repo: { full_name: "Other/Lib" } },
  number,
  created_at: `2026-01-${String(number).padStart(2, "0")}T00:00:00Z`,
  state: "open",
  draft: false,
  user: { login: "author" },
  head: { repo: { full_name: "other/lib" } },
});
const opinion = (state: string, login = "me") => ({ state, user: { login } });

function setup(t: TestContext) {
  const { read, cli, home, configure, suite, adopt, env } = fixture(t);
  suite();
  const { workspace } = adopt();
  const enable = (rules: object) => configure(pipelines, {}, undefined, rules);
  enable({ next: rule });
  const finish = (mode = "") => writeFileSync(join(workspace, "finish"), mode);
  const respond = (pages: object[][], reviews = {}, current = {}) =>
    writeFileSync(join(home, "responses"), JSON.stringify({ pages, reviews, current }));
  writeFileSync(
    join(home, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs")
const home = process.env.FACTORY_HOME
const args = process.argv.slice(2)
if (args[0] === "config") {
  if (fs.existsSync(home + "/interrupt")) {
    fs.writeFileSync(home + "/fetching", "")
    while (fs.existsSync(home + "/interrupt")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
  console.log("https"); process.exit()
}
fs.appendFileSync(home + "/reads", args.join(" ") + "\\n")
if (args[1] === "graphql") {
  const blockedBy = fs.existsSync(home + "/unknown") ? null : { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] }
  console.log("HTTP/2.0 200 OK\\r\\n\\r\\n" + JSON.stringify({ data: { repository: { issue: { blockedBy } } } }))
  return
}
const { pages, reviews, current } = JSON.parse(fs.readFileSync(home + "/responses"))
const path = args.at(-1).split("?")[0]
const [, , , , number, resource] = path.split("/")
if (path === "repos/example/app/issues" || path.startsWith("repos/example/app/issues/")) {
  const send = (data, status = 200) => console.log("HTTP/2.0 " + status + "\\r\\n\\r\\n" + JSON.stringify(data))
  if (!number) {
    if (!args.includes("--paginate")) process.exit(1)
    for (const page of pages) send(page)
    return
  }
  const file = home + "/assigned-" + number
  const item = { ...pages.flat().find(p => p.number == number), ...current[number] }
  if (fs.existsSync(file)) item.assignees = JSON.parse(fs.readFileSync(file))
  if (resource === "assignees") {
    if (!args.includes("assignees[]=me")) process.exit(1)
    const add = args.includes("POST")
    if (!add && !args.includes("DELETE")) process.exit(1)
    if (add && item.rejectStatus) {
      send({}, item.rejectStatus)
      console.error("gh: rejected (HTTP " + item.rejectStatus + ")")
      process.exitCode = 1
      return
    }
    if (item.throttled) {
      console.log("HTTP/2.0 429\\r\\nRetry-After: 300\\r\\n\\r\\n{}")
      process.exitCode = 1
      return
    }
    if (add && item.race) item.assignees.push({ login: "other" })
    item.assignees = add ? [...item.assignees, { login: "Me" }] : item.assignees.filter(u => u.login !== "Me")
    fs.writeFileSync(file, JSON.stringify(item.assignees))
    if (item.interrupt) setTimeout(() => process.exit(1), 30000)
    else if (add && item.offline) process.exit(1)
    else send(item, add ? 201 : 200)
  } else if (item.unavailable && fs.existsSync(file)) {
    send({}, 503)
    process.exitCode = 1
  } else send(item)
  return
}
if (args[0] !== "api" || args.includes("-X")) process.exit(1)
if (args.includes("--include") && fs.existsSync(home + "/failure")) {
  console.log(fs.readFileSync(home + "/failure", "utf8"))
  process.exit(1)
}
const response = resource === "reviews" ? reviews[number] : current[number]
if (response?.error) {
  console.error(response.error)
  process.exitCode = 1
  return
}
if (response?.status) {
  const status = response.status
  if (args.includes("--include")) console.log("HTTP/2.0 " + status + "\\r\\n" + (status === 503 ? "Retry-After: 300\\r\\n" : "") + "\\r\\n{}")
  console.error("gh: unavailable (HTTP " + status + ")")
  process.exitCode = 1
  return
}
const header = "HTTP/2.0 200 OK\\r\\n\\r\\n"
if (args.includes("--paginate")) {
  while (!number && fs.existsSync(home + "/hold-list")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  const data = number ? reviews[number] ?? [[]] : pages
  for (const page of Array.isArray(data) ? data : [data]) console.log(header + JSON.stringify(page))
  return
}
if (args.includes("--include")) process.stdout.write(header)
if (path === "user" && fs.existsSync(home + "/hold-scan")) setTimeout(() => process.exit(1), 30000)
else if (path === "user") console.log('{"login":"Me"}')
else if (!path.startsWith("repos/other/lib/pulls")) process.exit(1)
else console.log(JSON.stringify(current[number] ?? pages.flat().find(p => p.number == number)))
`,
  );
  async function get(...args: string[]) {
    return JSON.parse((await cli(...args)).stdout);
  }
  async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const value = await read();
      if (ready(value)) return value;
      await wait(40);
    }
    assert.fail("Timed out waiting for daemon");
  }
  const activations = (count: number) =>
    until(
      async (): Promise<Activation[]> => (await read("triggers")).activations,
      (list) => list.length === count && list.every((a) => a.result !== "pending"),
    );
  const start = (issue = "app#1", note = "ready") => get("queue", "dev", issue, note, "--workspace", workspace);
  const done = (id: string) =>
    until(
      () => read("show", id),
      (run) => run.status === "done",
    );
  const time = (seconds: number) => {
    writeFileSync(join(home, "new"), String(epoch + seconds * 1000));
    renameSync(join(home, "new"), join(home, "now"));
    Object.assign(env, { NODE_OPTIONS: `--import=${new URL("clock.mjs", import.meta.url)}` });
  };
  return { get, cli, home, enable, finish, respond, activations, start, done, until, configure, read, time };
}

const waiting = { ...rule, selection: "wait-for-one" };
const epoch = 1800000000000;

const implementation = {
  source: rule.source,
  repo: "Example/App",
  target: { pipeline: "dev", issue: "issue" },
};
const leaf = (number: number) => ({
  number,
  repository_url: "https://api.github.com/repos/Example/App",
  state: "open",
  created_at: new Date(epoch + number * 1000).toISOString(),
  labels: [{ name: "ready-for-agent" }],
  assignees: [],
  issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 1 },
  sub_issues_summary: { total: 0 },
});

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
    assert.equal((await get("show", a.task!)).params.issue, `example/app#${a.selection}`);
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
  const [rejected, raced] = a!.items!;
  assert.equal(rejected?.claim, undefined);
  assert.match(rejected?.error ?? "", /422/);
  assert.equal(raced?.claim?.state, "uncertain");
  await assert.rejects(cli("triggers", "release", raced.id), /Invalid action/);
  await assert.rejects(cli("triggers", "confirm", raced.id), /Expected only/);
  await get("triggers", "reject", raced.id);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "assigned-3"), "utf8")), [{ login: "other" }, { login: "Me" }]);
  respond(pages);
  await get("triggers", "retry", a!.id);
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
  const [first, second] = a!.items!;
  assert.equal(first?.claim?.state, "uncertain");
  assert.equal(second?.claim?.state, "uncertain");
  await assert.rejects(cli("triggers", "retry", a!.id), /ownership/);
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
  const [first, second] = a!.items!;
  assert.equal(first?.claim?.state, "verified");
  assert.match(first.error!, /clone refused/);
  unlinkSync(join(home, "fail-create"));
  await get("triggers", "retry", a!.id);
  const [retried] = await activations(1);
  assert.equal(retried?.items?.[0]?.task, first.id);
  enable({});
  assert.equal((await get("triggers")).activations[0].result, "cancelled");
  await get("triggers", "confirm", second!.id);
  enable({ next: implementation });
  await cli("stop");
  const file = join(home, "assigned-3");
  writeFileSync(file, JSON.stringify([{ login: "Me" }, { login: "other" }]));
  const released = await get("triggers", "release", second!.id);
  assert.equal(released.items[1].claim.state, "released");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), [{ login: "other" }]);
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

function searches(t: TestContext) {
  const context = setup(t);
  const { home, time, enable, read, until, respond, finish } = context;
  const file = (name: string) => join(home, name);
  time(0);
  enable({ next: waiting });
  respond([[]]);
  finish();
  const inspect = (ready: (list: Activation[]) => boolean) =>
    until(async (): Promise<Activation[]> => (await read("triggers")).activations, ready);
  const scans = () => readFileSync(file("reads"), "utf8").match(/pulls\?/g)?.length ?? 0;
  return { ...context, file, time, inspect, scans };
}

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

test("clearing a final Wait fires the Trigger once for the original Run", async (t) => {
  const { configure, finish, respond, start, activations, done, cli } = setup(t);
  const wait = { kind: "wait", condition: "issue-unblocked" };
  configure({ ...pipelines, dev: { ...dev, items: [...dev.items, wait] } }, {}, undefined, { next: rule });
  respond([[]]);
  finish();
  const run = await start();
  await done(run.id);
  const [activation] = await activations(1);
  assert.equal(activation?.sourceRun, run.runId);
  assert.equal(activation?.result, "empty");
  await cli("stop");
  assert.deepEqual(await activations(1), [activation]);
});

test("only matching completions fire, including underway Runs but not historical successes", async (t) => {
  const { enable, get, finish, start, done, respond, activations, cli, until } = setup(t);
  enable({});
  finish();
  const first = await start();
  await done(first.id);
  const { workspace } = first;
  unlinkSync(join(workspace, "finish"));
  const second = await start("other/lib#2");
  enable({ next: rule, wrongRepo: { ...rule, source: { pipeline: "dev", repo: "other/lib" } } });
  respond([[]]);
  assert.deepEqual((await get("triggers")).activations, []);
  finish();
  const [a] = await activations(1);
  assert.equal(a?.sourceRun, second.runId);
  assert.equal(a?.trigger, "next");
  assert.equal(a?.result, "empty");
  await done((await start("app#3", "ready-ish")).id);
  finish("failed");
  const failed = await start("app#4");
  await until(
    () => get("show", failed.id),
    (run) => run.status === "failed",
  );
  unlinkSync(join(workspace, "finish"));
  const cancelled = await start("app#5");
  assert.equal((await get("cancel", cancelled.id)).status, "cancelled");
  await cli("stop");
  assert.equal((await get("show", failed.id)).status, "failed");
  assert.deepEqual(await activations(1), [a]);
});

test("restart resumes each matching rule for each successful re-run of one Task", async (t) => {
  const { home, enable, finish, start, done, respond, get, until, cli, activations } = setup(t);
  enable({});
  finish();
  const { id, workspace } = await start();
  await done(id);
  unlinkSync(join(workspace, "finish"));
  const first = await start();
  enable({ a: rule, b: rule });
  respond([[pull(1), pull(2)]]);
  const hold = join(home, "hold-scan");
  writeFileSync(hold, "");
  finish();
  await done(id);

  finish("failed");
  await start();
  await until(
    () => get("show", id),
    (run) => run.status === "failed",
  );
  unlinkSync(join(workspace, "finish"));
  await start();
  assert.equal((await get("cancel", id)).status, "cancelled");
  finish();
  const last = await start();
  await done(id);
  assert.equal(last.id, id);
  assert.equal(last.number, 5);
  assert.notEqual(first.runId, last.runId);
  const pending: Activation[] = (await get("triggers")).activations;
  assert.equal(pending.length, 4);
  assert.ok(pending.every((a) => a.result === "pending"));
  for (const run of [first, last]) {
    assert.deepEqual(
      pending
        .filter((a) => a.sourceRun === run.runId)
        .map((a) => a.trigger)
        .sort(),
      ["a", "b"],
    );
  }

  await cli("stop");
  unlinkSync(hold);
  const settled = await activations(4);
  const identities = (list: Activation[]) =>
    new Map(list.map(({ id, sourceRun, trigger }) => [id, { sourceRun, trigger }]));
  assert.equal(identities(pending).size, 4);
  assert.deepEqual(identities(settled), identities(pending));
  assert.deepEqual(settled.map((a) => a.result).sort(), ["accepted", "accepted", "empty", "empty"]);
  await cli("stop");
  assert.deepEqual((await get("triggers")).activations, settled);
  const tasks = await get("list");
  assert.equal(tasks.length, 3);
  const source = tasks.find((task: { id: string }) => task.id === id);
  assert.equal(source.runId, last.runId);
  assert.equal(source.history.find((run: { number: number }) => run.number === first.number)?.runId, first.runId);
  assert.deepEqual(
    tasks
      .filter((task: { id: string }) => task.id !== id)
      .map((task: { params: { change: string } }) => task.params.change)
      .sort(),
    ["other/lib#1", "other/lib#2"],
  );
});

test("overlapping rules skip reserved PRs and submitted reviews across pages, never requeue after failure", async (t) => {
  const { home, configure, get, finish, start, respond, activations, cli } = setup(t);
  configure({ ...pipelines, alternate: { ...pipelines.review, key: ["scope", "change"] } }, {}, undefined, {
    a: rule,
    b: rule,
  });
  respond([[pull(4)]]);
  const paused = await get("queue", "--paused", "alternate", "different", url(4));
  assert.equal(paused.params.style, "brief");
  respond(
    [
      [
        pull(8),
        { ...pull(1), base: { repo: { full_name: "wrong/lib" } } },
        { ...pull(2), head: undefined },
        { ...pull(1), draft: true },
        { ...pull(2), user: { login: "me" } },
      ],
      [
        { ...pull(3), head: { repo: { full_name: "fork/lib" } } },
        pull(4),
        pull(5),
        { ...pull(6), user: null },
        pull(7),
      ],
    ],
    {
      5: [[], [opinion("COMMENTED")]],
      6: [[opinion("PENDING"), opinion("DISMISSED"), opinion("APPROVED", "else"), { state: "APPROVED", user: null }]],
    },
  );
  finish();
  await start();
  const list = await activations(2);
  assert.deepEqual(
    list.map((a) => [a.trigger, a.selection, a.result]),
    [
      ["a", 6, "accepted"],
      ["b", 7, "accepted"],
    ],
  );
  for (const a of list) {
    const run = await get("show", a.task!);
    assert.deepEqual(run.params, { scope: "full", change: `other/lib#${a.selection}`, style: "brief" });
    assert.equal(run.status, "running");
  }
  await cli("stop");
  assert.equal((await get("show", list[0]!.task!)).status, "failed");
  assert.deepEqual(await activations(2), list);
  assert.equal((await get("list")).length, 4);
  const reads = readFileSync(join(home, "reads"), "utf8");
  assert.match(reads, /--paginate repos\/other\/lib\/pulls\?/);
  assert.doesNotMatch(reads, /assign|POST|PATCH/);
});

test("a deleted head skips the selection and only a waiting Trigger takes the next PR", async (t) => {
  const { enable, finish, start, respond, activations } = setup(t);
  enable({ once: rule, next: { ...waiting, take: 1 } });
  respond([[pull(1), pull(2)]], {}, { 1: { ...pull(1), head: { repo: null } } });
  finish();
  await start();
  assert.deepEqual(
    (await activations(2)).map(({ trigger, selection, result }) => [trigger, selection, result]),
    [
      ["once", 1, "skipped"],
      ["next", 2, "accepted"],
    ],
  );
});

test("a stale selection is skipped without replacement and failed reads are not empty", async (t) => {
  const { finish, start, respond, activations } = setup(t);
  respond([[pull(1), pull(2)]], {}, { 1: { ...pull(1), state: "closed" } });
  finish();
  await start();
  const [a] = await activations(1);
  assert.equal(a?.selection, 1);
  assert.equal(a?.result, "skipped");
  respond([[pull(1)]], { 1: [[{ message: "unknown" }]] });
  await start();
  const failure = (await activations(2)).find((a) => a.result === "failed");
  assert.ok(failure?.error);
  assert.notEqual(failure.sourceRun, a?.sourceRun);
});

test("archived review still reserves the PR on a new head after restart", async (t) => {
  const { home, get, finish, start, respond, activations, cli, done } = setup(t);
  respond([[pull(1)]]);
  finish();
  await start();
  const [a] = await activations(1);
  assert.ok(a?.task);
  const run = await get("show", a.task);
  writeFileSync(join(run.workspace, "finish"), "");
  await done(a.task);
  const { origin } = new URL((await cli("open", "--print")).stdout.trim());
  const authorization = `Bearer ${readFileSync(join(home, "token"), "utf8")}`;
  const archive = await fetch(`${origin}/archive/${a.task}/${run.runId}/confirm`, {
    method: "POST",
    headers: { authorization },
  });
  assert.equal(archive.status, 200);
  assert.equal((await get("show", a.task)).archived, true);
  await cli("stop");
  const changed = pull(1);
  respond([[{ ...changed, head: { ...changed.head, sha: "new" } }]]);
  await start();
  const next = (await activations(2)).find((item) => item.id !== a.id);
  assert.equal(next?.result, "empty");
});

test("disabling during kickoff stops the remaining batch even after re-enabling", async (t) => {
  const { home, finish, start, read, until, respond, activations, enable } = setup(t);
  const batch = { ...rule, take: 2 };
  enable({ next: batch });
  writeFileSync(join(home, "interrupt"), "");
  respond([[pull(1), pull(2)]]);
  finish();
  await start();
  await until(async () => existsSync(join(home, "fetching")), Boolean);
  enable({ next: { ...batch, enabled: false } });
  await read("triggers");
  enable({ next: batch });
  unlinkSync(join(home, "interrupt"));
  const [a] = await activations(1);
  assert.equal(a?.result, "cancelled");
  assert.deepEqual(
    a.items?.map((item) => item.result),
    ["accepted", "skipped"],
  );
  assert.equal((await read("list")).length, 2);
});

test("a completion after listing sees PRs opened during the previous kickoff", async (t) => {
  const { home, finish, start, done, until, respond, activations } = setup(t);
  writeFileSync(join(home, "interrupt"), "");
  respond([[pull(1)]]);
  finish();
  await start();
  await until(async () => existsSync(join(home, "fetching")), Boolean);
  respond([[pull(1), pull(2)]]);
  await done((await start("app#2")).id);
  unlinkSync(join(home, "interrupt"));
  const settled = await activations(2);
  assert.deepEqual(settled.map((a) => a.selection).sort(), [1, 2]);
  assert.ok(settled.every((a) => a.result === "accepted"));
});

test("restart reconciles the exact Task during interrupted kickoff", async (t) => {
  const { home, finish, start, get, until, respond, activations, cli, enable } = setup(t);
  enable({ next: { ...rule, take: 2 } });
  writeFileSync(join(home, "interrupt"), "");
  respond([[pull(1), pull(2)]]);
  finish();
  await start();
  await until(async () => existsSync(join(home, "fetching")), Boolean);
  const [pending] = (await get("triggers")).activations;
  assert.equal(pending.result, "pending");
  assert.deepEqual(
    pending.items.map((i: { selection: number }) => i.selection),
    [1, 2],
  );
  await cli("stop");
  unlinkSync(join(home, "interrupt"));
  const [a] = await activations(1);
  assert.equal(a?.result, "accepted");
  assert.equal(a.id, pending.id);
  const tasks = await get("list");
  assert.equal(tasks.length, 3);
  assert.deepEqual(
    a.items?.map((item) => item.task),
    pending.items.map((i: { id: string }) => i.id),
  );
  assert.ok(a.items);
  for (const item of a.items) assert.ok(tasks.some((task: { id: string }) => task.id === item.task));
});

const everyMinute = { cron: "* * * * *", timeZone: "UTC" };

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
  respond([[pull(7)]]);
  unlinkSync(file("hold-list"));
  const [first, second] = await activations(2);
  assert.equal(first?.scheduledAt, epoch + tick * 1000);
  assert.equal(first.result, "empty");
  assert.equal(second?.scheduledAt, epoch + 4 * tick * 1000);
  assert.equal((await get("show", second.task!)).params.change, "other/lib#7");
  assert.equal(scans(), 2);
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

test("one invalid rule rejects the whole configuration before queueing", async (t) => {
  const { enable, cli, configure } = setup(t);
  for (const invalid of [
    ...[0, -1, 1.5, "2", "everything"].map((take) => ({ take })),
    ...[2, "all"].map((take) => ({ selection: "wait-for-one", take })),
    { source: { pipeline: "missing" } },
    ...["* * * *", "0 * * * * *", "60 * * * *", "*/0 * * * *", "0 0 31 FEB *", "* * * * 8"].map((cron) => ({
      source: { cron },
    })),
    { source: { ...everyMinute, pipeline: "dev" } },
    { source: { ...everyMinute, timeZone: "Unknown/Place" } },
    { source: { ...everyMinute, timeZone: "+03:00" } },
    { source: { pipeline: "dev", inputs: { unknown: "x" } } },
    { target: { ...rule.target, pr: "style" } },
    { ...implementation, target: { pipeline: "dev", issue: "note" } },
    { ...implementation, target: { ...implementation.target, inputs: { issue: "app#1" } } },
    { label: "ready" },
    { target: { ...rule.target, inputs: {} } },
    { target: { ...rule.target, inputs: { scope: "all", change: url(1) } } },
    { repo: "not a repository" },
    { selection: "wait-for-one", intervalSeconds: 0 },
    { selection: "wait-for-one", intervalSeconds: 1.5 },
    { selection: "wait-for-one", intervalSeconds: -1 },
  ]) {
    enable({ next: rule, invalid: { ...rule, ...invalid } });
    await assert.rejects(
      cli("queue", "--paused", "dev", "app#1"),
      /unknown|selected PR|selected issue|label requires|Missing parameter|invalid/i,
    );
  }
  configure({ dev, review: { ...pipelines.review, key: ["scope"] } }, {}, undefined, { next: rule });
  await assert.rejects(cli("queue", "--paused", "dev", "app#1"), /keyed pr/);
});
