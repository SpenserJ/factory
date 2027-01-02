import { waitFor } from "./wait-for.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import type { Run } from "../shared/index.ts";
import { dev } from "./fixture.ts";
import { wait, epoch, setup, mergeWait } from "./wait-fixture.ts";
import { defined } from "../shared/defined.ts";

test("only confirmed native closure starts the waiting Run, never a paused request", async (t) => {
  const { workspace, cli, calls, time, queue, reply, until, path } = setup(t);
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#2")).stdout);
  reply("CLOSED", "OPEN");
  const { id } = await queue("app#1");
  const blocked = await until(id, (run) => run.poll?.result === "blocked");
  assert.equal(blocked.poll?.nextCheck, epoch + 60000);
  assert.deepEqual(blocked.poll?.blockers, ["example/lib#2"]);
  assert.match(defined(calls()[0]), /blockedBy.*owner=example.*repo=app.*number=1/);
  reply("UNKNOWN");
  time(60);
  assert.equal((await until(id, (run) => run.poll?.result === "unknown")).poll?.blockers, undefined);
  writeFileSync(path("fail"), "");
  writeFileSync(path("response"), "HTTP/2.0 429 Too Many Requests\r\nRetry-After: 300\r\n\r\n{}");
  time(120);
  const error = await until(id, (run) => run.poll?.result === "error");
  assert.equal(error.poll?.nextCheck, epoch + 420000);
  writeFileSync(path("response"), "HTTP/2.0 503 Unavailable\r\n\r\n{}");
  time(420);
  const retry = await until(id, (run) => run.poll?.failures === 2);
  assert.equal(retry.poll?.nextCheck, epoch + 660000);
  await cli("stop");
  renameSync(path("fail"), path("ok"));
  reply("CLOSED", "CLOSED");
  time(659);
  assert.equal((await until(id, (run) => run.status === "wait")).sessionId, "");
  assert.equal(calls().length, 4);
  assert.ok(!existsSync(join(workspace, ".factory/runs", id, "steps/implement")));
  time(660);
  await until(id, (run) => run.status === "done");
  time(900);
  const list = JSON.parse((await cli("list")).stdout);
  assert.equal(list.length, 2);
  assert.equal(list[1].id, paused.id);
  assert.equal(list[1].status, undefined);
  assert.equal(calls().length, 5);
});

test("restart preserves the Review target, Step cursor, override and following barriers", async (t) => {
  const { workspace, cli, configure, calls, time, queue, reply, until } = setup(t);
  const cwd = join(workspace, "example/app");
  execFileSync("git", ["config", `url.${cwd}.insteadOf`, "https://github.com/example/app.git"], { cwd });
  execFileSync("git", ["update-ref", "refs/pull/42/head", "HEAD"], { cwd });
  configure({
    dev: {
      ...dev,
      params: { issue: dev.params.issue, change: { type: "pr" } },
      key: ["change"],
      items: [
        ...dev.items,
        { ...wait, intervalSeconds: 7 },
        { kind: "step", name: "review", prompt: "/review" },
        wait,
        { kind: "gate", name: "trust" },
        { kind: "step", name: "post", prompt: "/post" },
      ],
    },
  });
  reply("OPEN");
  const { id } = await queue("app#1", "https://github.com/example/app/pull/42");
  const before = await until(id, (run) => run.poll?.result === "blocked");
  assert.equal(before.poll?.nextCheck, epoch + 7000);
  await cli("stop");
  configure({ dev });
  reply();
  time(7);
  const after = await until(id, (run) => run.status === "gate");
  assert.equal(after.reviewTarget, "example/app#42");
  assert.equal(after.runId, before.runId);
  assert.equal(defined(after.steps[0]).sessionId, before.sessionId);
  assert.deepEqual(
    after.steps.map((s) => s.status),
    ["done", "done", "pending"],
  );
  assert.equal(defined(after.steps[1]).attempts.length, 0);
  assert.equal(calls().length, 3);
});

test("Check now replaces a stalled poll and bypass lasts for one visit only", async (t) => {
  const { configure, workspace, path, time, queue, reply, until, request } = setup(t);
  configure({ dev: { ...dev, items: [...dev.items, wait, { kind: "step", name: "review", prompt: "/review" }] } });
  writeFileSync(join(workspace, "block-review"), "");
  writeFileSync(path("delay"), "");
  t.onTestFinished(() => rmSync(path("delay"), { force: true }));
  reply();
  renameSync(path("response"), path("late"));
  reply("OPEN");
  const { id } = await queue("app#1");
  const first = await until(id, (r) => r.status === "wait" && existsSync(path("stalled")));
  const recover = (run: Run, action: object) =>
    request("POST", `/recover/${id}`, { runId: run.runId, updatedAt: run.updatedAt, ...action });
  await recover(first, { action: "check" });
  const waiting = await until(id, (r) => r.poll?.result === "blocked");
  rmSync(path("delay"));
  await waitFor(() => assert.ok(existsSync(path("returned"))));
  time(60);
  const refreshed = await until(id, (r) => r.poll?.nextCheck === epoch + 120000);
  assert.equal(refreshed.status, "wait");
  assert.equal(refreshed.updatedAt, waiting.updatedAt);
  const move = { action: "move", destination: "review", mode: "fresh", note: "manual check", bypass: true };
  await assert.rejects(recover(waiting, { ...move, bypass: false }), /Confirm Wait/);
  await assert.rejects(recover(waiting, { ...move, note: " " }), /Confirm Wait/);
  await recover(waiting, move);
  const blocked = await until(id, (r) => r.status === "blocked");
  assert.match(defined(blocked.steps[1]).prompt, /condition NOT verified.*manual check/);
  await recover(blocked, { ...move, destination: "implement", note: "", bypass: false });
  const back = await until(id, (r) => r.poll?.result === "blocked");
  assert.equal(back.steps[1]?.status, "pending");
  assert.equal(back.hold?.bypassReason, undefined);
  assert.equal(back.status, "wait");
});

test("restarting the current Reaction keeps its event and returns to the same Wait", async (t) => {
  const { queue, until, emit, time, request, workspace } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  rmSync(join(workspace, "finish"));
  await emit(id, "comment:10");
  time(6);
  const active = await until(id, (r) => !!r.hold?.active && !!r.sessionId);
  await request("POST", `/recover/${id}`, {
    action: "move",
    runId: active.runId,
    updatedAt: active.updatedAt,
    destination: active.step,
    mode: "fresh",
    note: "try again",
    bypass: false,
  });
  const next = await until(id, (r) => !!r.sessionId && r.sessionId !== active.sessionId);
  assert.deepEqual(next.hold?.active, active.hold?.active);
  assert.equal(next.steps.length, active.steps.length);
  writeFileSync(join(workspace, "finish"), "");
  const returned = await until(id, (r) => r.status === "wait" && r.poll?.result === "open");
  assert.equal(returned.hold?.active, undefined);
  assert.equal(returned.hold?.seen?.length, 1);
  assert.equal(returned.steps.at(-1)?.attempts.length, 1);
});

test("in-flight checks do not overlap or advance a cancelled Run", async (t) => {
  const { cli, path, time, calls, queue, reply, until } = setup(t);
  writeFileSync(path("hold"), "");
  reply();
  const { id } = await queue("app#1");
  await until(id, () => calls().length === 1);
  time(600);
  await cli("cancel", id);
  renameSync(path("hold"), path("release"));
  assert.equal((await until(id, (run) => run.status === "cancelled")).sessionId, "");
  assert.equal(calls().length, 1);
});

test("partial reads cannot clear a terminal Wait and rate resets survive restart", async (t) => {
  const { configure, cli, path, time, queue, reply, until, calls } = setup(t);
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  const blockedBy = { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [] };
  writeFileSync(
    path("response"),
    `HTTP/2.0 200 OK\n\n${JSON.stringify({ data: { repository: { issue: { blockedBy } } } })}`,
  );
  const { id } = await queue("app#1");
  const before = await until(id, (run) => run.poll?.result === "unknown");
  writeFileSync(
    path("response"),
    `HTTP/2.0 403 Forbidden\nX-RateLimit-Remaining: 0\nX-RateLimit-Reset: ${epoch / 1000 + 600}\n\n{}`,
  );
  time(60);
  const limited = await until(id, (run) => run.poll?.result === "error");
  assert.equal(limited.poll?.nextCheck, epoch + 600000);
  await cli("stop");
  reply();
  time(601);
  const done = await until(id, (run) => run.status === "done");
  assert.equal(done.sessionId, before.sessionId);
  assert.equal(done.handoff, defined(before.steps[0]).handoff);
  assert.equal(calls().length, 3);
});

test("validate the interval and poll the selected required Jira work-item", async (t) => {
  const { configure, queue, calls, until, path, expectDaemonDiagnostic } = setup(t);
  expectDaemonDiagnostic(/pipelines\.dev\.items\[0\]\.intervalSeconds/);
  for (const intervalSeconds of [0, -1, 1.5]) {
    configure({ dev: { ...dev, items: [{ ...wait, intervalSeconds }, ...dev.items] } });
    await assert.rejects(queue("app#1"), /intervalSeconds/);
  }
  const params = { ...dev.params, target: { type: "work-item" } };
  configure({ dev: { ...dev, params, items: [wait, ...dev.items] } });
  await assert.rejects(queue("app#1", "", "ABC-1"), /required work-item/);
  configure({ dev: { ...dev, params, items: [{ ...wait, issue: "target" }, ...dev.items] } });
  writeFileSync(path("jira"), JSON.stringify({ key: "ABC-1", fields: { issuelinks: [] } }));
  const { id } = await queue("app#1", "", "ABC-1");
  await until(id, (run) => run.status === "done");
  assert.deepEqual(calls(), ["jira workitem view ABC-1 --json --fields issuelinks"]);
});

test("Jira resumes only after every blocker is Done and leaves paused requests alone", async (t) => {
  const { cli, queue, calls, until, path, time, workspace } = setup(t);
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "ABC-2")).stdout);
  const type = { inward: "is blocked by", outward: "blocks" };
  const blocker = (key?: string, issue = "ABC-3") => ({
    type,
    inwardIssue: { key: issue, fields: { status: { name: "Closed", statusCategory: { key } } } },
  });
  function reply(issuelinks?: object[]) {
    writeFileSync(path("jira"), JSON.stringify({ key: "ABC-1", fields: { issuelinks } }));
  }
  reply([blocker("done", "ABC-4"), blocker("indeterminate"), blocker("new", "ABC-5")]);
  const { id, runId } = await queue("ABC-1");
  const held = await until(id, (run) => run.poll?.result === "blocked");
  assert.equal(held.hold?.issue, "ABC-1");
  assert.deepEqual(held.poll?.blockers, ["ABC-3", "ABC-5"]);
  assert.equal(held.sessionId, "");
  reply([blocker()]);
  time(60);
  await until(id, (run) => run.poll?.result === "unknown");
  reply();
  time(120);
  await until(id, (run) => run.poll?.result === "unknown" && run.poll.nextCheck === epoch + 180000);
  writeFileSync(path("fail"), "");
  reply([]);
  time(180);
  await until(id, (run) => run.poll?.result === "error");
  await cli("stop");
  renameSync(path("fail"), path("ok"));
  reply([blocker("done"), { type, outwardIssue: {} }, { type: { inward: "relates to" }, inwardIssue: {} }]);
  time(299);
  assert.equal((await until(id, (run) => run.status === "wait")).sessionId, "");
  assert.ok(!existsSync(join(workspace, ".factory/runs", runId, "steps/implement")));
  assert.equal(calls().length, 4);
  time(300);
  const done = await until(id, (run) => run.status === "done");
  assert.equal(done.runId, runId);
  assert.match(defined(done.steps[0]?.handoff), /No changes needed/);
  const list = JSON.parse((await cli("list")).stdout);
  assert.equal(list.length, 2);
  assert.equal(list[1].id, paused.id);
  assert.equal(list[1].status, undefined);
  assert.equal(calls().length, 5);
});

test("a changed Wait PR blocks resume after restart until fresh verification succeeds", async (t) => {
  const { cli, configure, path, time, queue, reply, until } = setup(t);
  const merged = { kind: "wait", condition: "merged", pr: "https://github.com/example/app/pull/42" };
  configure({ dev: { ...dev, items: [wait, ...dev.items, merged] } });
  reply("OPEN");
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "blocked");
  await cli("stop");
  configure({ dev });
  const gh = readFileSync(path("gh"), "utf8");
  writeFileSync(path("gh"), gh.replace('"number":42', '"number":43'));
  reply();
  time(60);
  const held = await until(id, (r) => r.poll?.result === "error");
  assert.match(defined(held.poll?.error), /example\/app#42.*wrong PR number/);
  assert.equal(held.sessionId, "");
  assert.equal(held.poll?.nextCheck, epoch + 180000);
  writeFileSync(path("gh"), gh);
  time(180);
  await until(id, (r) => r.steps[0]?.status === "done");
});

test("a failed resume backs off and retries until the Run can start", async (t) => {
  const { workspace, time, queue, reply, until } = setup(t);
  reply("OPEN");
  const { id } = await queue("app#1");
  await until(id, (run) => run.poll?.result === "blocked");
  renameSync(workspace, `${workspace}.moved`);
  reply();
  time(60);
  const first = await until(id, (run) => run.poll?.result === "error");
  assert.match(defined(first.poll?.error), /Cannot resume/);
  assert.equal(first.poll?.nextCheck, epoch + 180000);
  time(180);
  assert.equal((await until(id, (run) => run.poll?.failures === 2)).poll?.nextCheck, epoch + 420000);
  renameSync(`${workspace}.moved`, workspace);
  time(420);
  await until(id, (run) => run.status === "done");
});
