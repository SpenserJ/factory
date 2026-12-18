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
    setTimeout(() => process.exit(1), 10000)
    return
  }
  console.log("https"); process.exit()
}
fs.appendFileSync(home + "/reads", args.join(" ") + "\\n")
if (args[1] === "graphql") {
  const blockedBy = { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] }
  console.log("HTTP/2.0 200 OK\\r\\n\\r\\n" + JSON.stringify({ data: { repository: { issue: { blockedBy } } } }))
  return
}
const { pages, reviews, current } = JSON.parse(fs.readFileSync(home + "/responses"))
const path = args.at(-1).split("?")[0]
const [, , , , number, resource] = path.split("/")
if (args[0] !== "api" || args.includes("-X")) process.exit(1)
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
function paginated(pages) {
  const headers = args.includes("--include") ? "HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n" : ""
  console.log("[" + pages.map(page => headers + JSON.stringify(page)).join("\\n,") + "]")
}
if (path === "user" && fs.existsSync(home + "/hold-scan")) setTimeout(() => process.exit(1), 30000)
else if (path === "user") console.log('{"login":"Me"}')
else if (!path.startsWith("repos/other/lib/pulls")) process.exit(1)
else if (!number) paginated(pages)
else if (resource === "reviews") paginated(reviews[number] ?? [[]])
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
    writeFileSync(join(home, "new"), String(1800000000000 + seconds * 1000));
    renameSync(join(home, "new"), join(home, "now"));
    Object.assign(env, { NODE_OPTIONS: `--import=${new URL("clock.mjs", import.meta.url)}` });
  };
  return { get, cli, home, enable, finish, respond, activations, start, done, until, configure, time, read };
}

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
  assert.match(reads, /--paginate --slurp repos\/other\/lib\/pulls\?/);
  assert.doesNotMatch(reads, /assign|POST|PATCH/);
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

test("one invalid rule rejects the whole configuration before queueing", async (t) => {
  const { enable, cli, configure } = setup(t);
  for (const invalid of [
    ...[0, -1, 1.5, "2", "everything"].map((take) => ({ take })),
    { source: { pipeline: "missing" } },
    { source: { pipeline: "dev", inputs: { unknown: "x" } } },
    { target: { ...rule.target, pr: "style" } },
    { target: { ...rule.target, inputs: {} } },
    { target: { ...rule.target, inputs: { scope: "all", change: url(1) } } },
    { repo: "not a repository" },
  ]) {
    enable({ next: rule, invalid: { ...rule, ...invalid } });
    await assert.rejects(cli("queue", "--paused", "dev", "app#1"), /unknown|selected PR|Missing parameter|invalid/i);
  }
  configure({ dev, review: { ...pipelines.review, key: ["scope"] } }, {}, undefined, { next: rule });
  await assert.rejects(cli("queue", "--paused", "dev", "app#1"), /keyed pr/);
});
