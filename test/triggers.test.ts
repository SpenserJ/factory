import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import type { Activation } from "../shared/index.ts";
import { dev } from "./fixture.ts";
import { rule, pipelines, pull, setup, waiting } from "./trigger-fixture.ts";
import { defined } from "../shared/defined.ts";

const url = (number: number) => `https://github.com/other/lib/pull/${number}`;
const opinion = (state: string, login = "me") => ({ state, user: { login } });

test("queue rejects a Trigger targeting a Pipeline without a keyed PR", async (t) => {
  const { configure, cli, expectDaemonDiagnostic } = setup(t);
  expectDaemonDiagnostic(/review: selected PR must be a keyed pr input/);
  configure({ dev, review: { ...pipelines.review, key: ["scope"] } }, {}, undefined, { next: rule });
  await assert.rejects(cli("queue", "--paused", "dev", "app#1"), /keyed pr/);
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
    const run = await get("show", defined(a.task));
    assert.deepEqual(run.params, { scope: "full", change: `other/lib#${a.selection}`, style: "brief" });
    assert.equal(run.status, "running");
  }
  await cli("stop");
  assert.equal((await get("show", defined(list[0]?.task))).status, "failed");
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
