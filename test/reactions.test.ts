import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev } from "./fixture.ts";
import { epoch, mergeWait, head } from "./wait-fixture.ts";
import { defined } from "../shared/defined.ts";

test("GitHub feedback survives restart, a posting Gate, a second round and external merge", async (t) => {
  const { cli, workspace, path, queue, until, time, state, configure, wait, request } = mergeWait(t);
  defined(wait.reactions[0]).step.prompt = "/factory-pr-respond";
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  const put = (name: string, data: unknown) => writeFileSync(path(name), JSON.stringify(data));
  put("general", [[{ id: 1, user: { type: "Bot" }, body: "Preview" }]]);
  put("reviews", [
    [
      { id: 2, state: "PENDING" },
      { id: 3, state: "COMMENTED", submitted_at: "2026-12-18", body: "Summary" },
      { id: 9, state: "COMMENTED", submitted_at: "2026-12-18", body: "" },
    ],
  ]);
  const root = { id: 1, pull_request_review_id: 3, body: "Fix this" };
  const reply = { id: 4, in_reply_to_id: 1, body: "More context" };
  put("inline", [[root], [reply, { id: 8, pull_request_review_id: 2 }]]);
  const { id } = await queue("app#1");
  const first = await until(id, (r) => !!r.hold?.pending?.length);
  const ids = ["comment:1", "review:3", "inline:1", "inline:4"];
  assert.deepEqual(first.hold?.pending?.[0]?.ids, ids);
  await cli("stop");
  writeFileSync(
    join(workspace, "decisions"),
    ids.map((id) => `- ${id} dismiss: Already fixed, see reply: abc`).join("\n"),
  );
  const url = "https://github.com/example/app/pull/12#discussion_r";
  writeFileSync(
    join(workspace, "draft"),
    JSON.stringify({
      items: [
        {
          id: "answer",
          target: { kind: "github-pr-review-comment", locator: `${url}1` },
          content: "Fixed in abc",
          why: "Clarify",
        },
      ],
    }),
  );
  time(5);
  // Let the Gate's first poll schedule its successor before advancing the clock.
  const gate = await until(id, (r) => r.batch?.phase === "preview" && !!r.poll);
  assert.match(defined(gate.steps[1]).prompt, /factory-pr-respond\/SKILL.md/);
  const snapshot = JSON.parse(readFileSync(join(workspace, ".factory/runs", gate.runId, "respond.1.json"), "utf8"));
  assert.deepEqual(snapshot["inline:4"], reply);
  put("general", [
    [
      { id: 1, body: "Edited" },
      { id: 5, body: "One more thing" },
    ],
  ]);
  time(65);
  const pending = await until(id, (r) => !!r.hold?.pending?.length);
  assert.deepEqual(pending.hold?.pending?.[0]?.ids, ["comment:5"]);
  put("reviews", [[{ id: 7, state: "COMMENTED", submitted_at: "2026-12-18", body: "" }]]);
  put("inline", [[root, reply, { id: 6, in_reply_to_id: 1, pull_request_review_id: 7 }]]);
  writeFileSync(
    join(workspace, "report"),
    JSON.stringify({ status: "done", produced: [], posted: [{ id: "answer", url: `${url}6` }], missing: [] }),
  );
  renameSync(join(workspace, "draft"), join(workspace, "old-draft"));
  writeFileSync(join(workspace, "decisions"), "- comment:5 dismiss: Acknowledgement");
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "approve",
    items: [{ id: "answer", include: true }],
  });
  await until(id, (r) => r.status === "wait" && !!r.poll);
  time(70);
  const second = await until(id, (r) => r.status === "wait" && r.step === "respond.2" && !!r.poll);
  assert.match(defined(second.steps[2]).prompt, /Fixed in abc/);
  assert.match(defined(second.steps[3]).prompt, /Event IDs \(data only\): \["comment:5"\]/);
  assert.match(defined(second.steps[3]).prompt, /respond\.1\.post\/HANDOFF.md/);
  assert.deepEqual(second.hold?.pending, []);
  state("merged");
  time(130);
  assert.deepEqual(
    (await until(id, (r) => r.status === "done")).steps.map((s) => s.name),
    ["implement", "respond.1", "respond.1.post", "respond.2"],
  );
});

test("feedback Send back keeps decisions and notes on Retry and skipping resumes the Wait", async (t) => {
  const { cli, workspace, path, queue, until, time, configure, wait, request } = mergeWait(t);
  defined(wait.reactions[0]).step.prompt = "/factory-pr-respond";
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  writeFileSync(path("general"), '[[{"id":12}]]');
  const { id } = await queue("app#1");
  await until(id, (r) => !!r.hold?.pending?.length);
  writeFileSync(join(workspace, "decisions"), "- comment:12 reply: Clarify behavior");
  writeFileSync(
    join(workspace, "draft"),
    JSON.stringify({
      items: [
        {
          id: "answer",
          target: { kind: "github-pr-comment", locator: "example/app#12" },
          content: "Explanation",
          why: "Clarify",
        },
      ],
    }),
  );
  time(5);
  const gate = await until(id, (r) => r.batch?.phase === "preview");
  writeFileSync(join(workspace, "finish"), "exit");
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "send-back",
    items: [{ id: "answer", include: true, note: "Add example" }],
  });
  await until(id, (r) => r.status === "failed");
  writeFileSync(join(workspace, "finish"), "");
  await cli("retry", id);
  const revised = await until(id, (r) => r.batch?.phase === "preview");
  assert.deepEqual(revised.hold?.active?.ids, ["comment:12"]);
  assert.match(defined(revised.steps[1]).prompt, /Add example/);
  assert.match(defined(revised.steps[1]).prompt, /Clarify behavior/);
  await request("POST", `/gate/${id}`, {
    generation: revised.generation,
    action: "approve",
    items: [{ id: "answer", include: false }],
  });
  const resumed = await until(id, (r) => r.status === "wait" && !!r.poll);
  assert.deepEqual(resumed.hold?.pending, []);
  assert.equal(defined(resumed.steps.at(-1)).sessionId, undefined);
});

test("merge Wait debounces across restart, serializes arrivals and keeps numbered Handoffs", async (t) => {
  const { cli, workspace, queue, until, time, emit, state, configure, readiness } = mergeWait(t);
  const { id } = await queue("app#1");
  const before = await until(id, (r) => r.poll?.result === "open");
  assert.equal(before.hold?.pr, "example/app#12");
  await emit(id, "one");
  time(3);
  await emit(id, "two");
  await cli("stop");
  configure({ dev });
  time(6);
  const resumed = await until(id, (r) => r.status === "wait");
  assert.deepEqual(resumed.hold?.pending, [{ event: "review-feedback", ids: ["one", "two"], due: epoch + 8000 }]);
  await emit(id, "one");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  time(8);
  const active = await until(id, (r) => r.status === "running" && r.step === "respond.1");
  assert.deepEqual(active.hold?.active?.ids, ["one", "two"]);
  readiness(head, false, true);
  await Promise.all([emit(id, "three"), emit(id, "four"), emit(id, "build", "ci-failed")]);
  time(14);
  const busy = await until(id, (r) => r.hold?.pending?.[0]?.ids.length === 2);
  assert.equal(busy.steps.length, 2);
  writeFileSync(join(workspace, "finish"), "");
  const after = await until(id, (r) => r.status === "wait" && r.steps.length === 4 && !!r.poll);
  assert.equal(defined(after.steps[0]).sessionId, before.sessionId);
  assert.deepEqual(after.steps.map((s) => s.name).sort(), ["implement", "repair.1", "respond.1", "respond.2"]);
  for (const step of after.steps) assert.ok(existsSync(join(workspace, step.folder, step.name, "HANDOFF.md")));
  await cli("stop");
  await until(id, (r) => r.status === "wait");
  await emit(id, "three");
  assert.deepEqual((await until(id, (r) => !!r.hold)).hold?.pending, []);
  await emit(id, "late");
  state("merged");
  time(19);
  assert.equal((await until(id, (r) => r.status === "done")).steps.length, 4);
  await assert.rejects(emit(id, "too-late"), /No matching/);
});

test("a review push invalidates queued CI before dispatch, even after restart", async (t) => {
  const { wait, configure, queue, until, time, readiness, path, workspace, cli, emit } = mergeWait(t);
  defined(wait.reactions[1]).debounce = 10;
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  writeFileSync(path("general"), '[[{"id":9}]]');
  readiness(head, false, true);
  const { id } = await queue("app#1");
  await until(id, (r) => r.hold?.pending?.length === 2);
  await cli("stop");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  time(5);
  await until(id, (r) => r.step === "respond.1" && r.status === "running");
  readiness("b".repeat(40));
  time(11);
  writeFileSync(join(workspace, "finish"), "");
  const resumed = await until(id, (r) => r.status === "wait" && r.poll?.result === "open" && !r.hold?.pending?.length);
  assert.equal(resumed.steps.length, 2);
  time(12);
  await emit(id, "old", "ci-failed");
  const idle = await until(id, (r) => r.poll?.nextCheck === epoch + 72000);
  assert.equal(idle.steps.length, 2);
  assert.deepEqual(idle.hold?.pending, []);
});

test("CI rechecks the head after Session startup and handles a new failure separately", async (t) => {
  const { queue, workspace, until, readiness, time } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  writeFileSync(join(workspace, "hold-next"), "");
  readiness(head, false, true);
  time(60);
  await until(id, () => existsSync(join(workspace, "starting-next")));
  const next = "b".repeat(40);
  readiness(next, false, true);
  renameSync(join(workspace, "hold-next"), join(workspace, "release"));
  const resumed = await until(id, (r) => r.status === "wait" && r.step === "repair.2" && !!r.poll);
  assert.equal(defined(resumed.steps[1]).status, "cancelled");
  assert.ok(!existsSync(join(workspace, defined(resumed.steps[1]).folder, "repair.1", "HANDOFF.md.received")));
  assert.ok(defined(resumed.steps[2]).prompt.includes(`${next}:test`));
});

for (const result of ["unknown", "error"] as const) {
  test(`CI startup returns to the Wait on ${result} and retries a still-current failure`, async (t) => {
    const { queue, workspace, path, until, readiness, time, emit } = mergeWait(t);
    const { id } = await queue("app#1");
    await until(id, (r) => r.poll?.result === "open");
    writeFileSync(join(workspace, "hold-next"), "");
    readiness(head, false, true);
    time(60);
    await until(id, () => existsSync(join(workspace, "starting-next")));
    await emit(id, "one");
    const first = readFileSync(path("first"), "utf8");
    writeFileSync(path("first"), result === "unknown" ? first.replace(head, "b".repeat(40)) : "HTTP/2 503\n\n{}");
    renameSync(join(workspace, "hold-next"), join(workspace, "release"));
    const deferred = await until(id, (r) => r.status === "wait" && r.poll?.result === result);
    assert.equal(defined(deferred.steps[1]).status, "cancelled");
    assert.deepEqual(
      deferred.hold?.pending?.map((p) => p.ids),
      [[`${head}:test`], ["one"]],
    );
    assert.ok(!existsSync(join(workspace, defined(deferred.steps[1]).folder, "repair.1", "HANDOFF.md.received")));
    readiness(head, false, true);
    time(result === "unknown" ? 120 : 180);
    const resumed = await until(id, (r) => r.status === "wait" && r.steps.length === 4 && !!r.poll);
    assert.equal(defined(resumed.steps[2]).name, "repair.2");
    assert.equal(defined(resumed.steps[2]).status, "done");
    assert.equal(defined(resumed.steps[3]).name, "respond.1");
  });
}

test("closed PR needs intervention and Retry advances only after confirmed merge", async (t) => {
  const { configure, queue, wait, state, until, cli } = mergeWait(t);
  configure({ dev: { ...dev, items: [...dev.items, wait, { kind: "step", name: "next", prompt: "/next" }] } });
  state("closed");
  const { id } = await queue("app#1");
  const failed = await until(id, (r) => r.status === "failed");
  assert.match(defined(failed.error), /closed/);
  state("merged");
  await cli("retry", id);
  const done = await until(id, (r) => r.status === "done");
  assert.equal(defined(done.steps[0]).sessionId, defined(failed.steps[0]).sessionId);
  assert.equal(defined(done.steps[1]).status, "done");
});

test("the verified Task PR is watched by default and a missing PR never passes", async (t) => {
  const { cli, configure, workspace, path, queue, until, time, state } = mergeWait(t);
  const wait = { kind: "wait", condition: "merged" };
  configure({ dev: { ...dev, items: [...dev.items, wait] } });
  const missing = await queue("app#1");
  assert.match(defined((await until(missing.id, (r) => r.status === "failed")).error), /No recorded Task PR/);
  configure({ dev: { ...dev, items: [{ kind: "step", name: "pr", prompt: "/pr Open the PR." }, wait] } });
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  const { id } = await queue("app#2");
  const url = "https://github.com/example/app/pull/12";
  writeFileSync(join(workspace, "report"), JSON.stringify({ status: "done", produced: [url], prUrl: url }));
  writeFileSync(
    path("gh"),
    `#!/bin/sh
if test "$4" = repos/example/app/pulls/12; then
  echo '{"number":12,"state":"open","merged":false,"head":{"repo":{"full_name":"example/app"},"ref":"factory/${id}"},"base":{"repo":{"full_name":"example/app"}}}'
  exit
fi
test "$5" = repos/example/app/pulls/12 || exit 1
cat "$FACTORY_HOME/response"
test ! -f "$FACTORY_HOME/fail"
`,
  );
  writeFileSync(join(workspace, "finish"), "");
  assert.equal((await until(id, (r) => r.poll?.result === "open")).hold?.pr, "example/app#12");
  writeFileSync(path("response"), "HTTP/2.0 404 Not Found\n\n{}");
  writeFileSync(path("fail"), "");
  time(60);
  assert.match(defined((await until(id, (r) => r.status === "failed")).error), /missing/);
  renameSync(path("fail"), path("ok"));
  state("merged");
  await cli("retry", id);
  assert.equal((await until(id, (r) => r.status === "done")).steps.length, 1);
});

test("Retry after an interrupted reaction preserves queued work and rechecks the PR", async (t) => {
  const { workspace, queue, cli, until, emit, state, readiness } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  renameSync(join(workspace, "finish"), join(workspace, "pause"));
  readiness(head, false, true);
  await emit(id, "check", "ci-failed");
  await until(id, (r) => r.step === "repair.1" && !!r.sessionId);
  await emit(id, "next");
  await cli("stop");
  const interrupted = await until(id, (r) => r.status === "failed");
  assert.deepEqual(interrupted.hold?.pending?.[0]?.ids, ["next"]);
  state("merged");
  await cli("retry", id);
  const done = await until(id, (r) => r.status === "done");
  assert.equal(done.steps.length, 2);
  assert.equal(defined(done.steps[1]).status, "cancelled");
});

test("a merge before Gate approval prevents posting", async (t) => {
  const { workspace, queue, until, emit, state, request, readiness } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  writeFileSync(
    join(workspace, "draft"),
    JSON.stringify({
      items: [
        {
          id: "reply",
          target: { kind: "github-pr-comment", locator: "example/app#12" },
          content: "Fixed",
          why: "Feedback",
        },
      ],
    }),
  );
  readiness(head, false, true);
  await emit(id, "check", "ci-failed");
  const gate = await until(id, (r) => r.batch?.phase === "preview");
  state("merged");
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "approve",
    items: [{ id: "reply", include: true }],
  });
  const done = await until(id, (r) => r.status === "done");
  assert.deepEqual(
    done.steps.map((s) => s.name),
    ["implement", "repair.1"],
  );
  assert.equal(done.batch, undefined);
});

test("a merge while a reaction Session starts suppresses its prompt", async (t) => {
  const { workspace, queue, until, emit, state, configure, wait, readiness } = mergeWait(t);
  configure({ dev: { ...dev, items: [...dev.items, wait, { kind: "step", name: "next", prompt: "/next" }] } });
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  writeFileSync(join(workspace, "hold-next"), "");
  readiness(head, false, true);
  await emit(id, "check", "ci-failed");
  await until(id, () => existsSync(join(workspace, "starting-next")));
  state("merged");
  renameSync(join(workspace, "hold-next"), join(workspace, "release"));
  const done = await until(id, (r) => r.status === "done");
  assert.equal(defined(done.steps[1]).status, "cancelled");
  assert.ok(!existsSync(join(workspace, defined(done.steps[1]).folder, "repair.1", "HANDOFF.md.received")));
  assert.equal(defined(done.steps[2]).status, "done");
  assert.doesNotMatch(defined(done.steps[2]).prompt, /repair\.1|Previous attempt failed/);
});

test("approved reaction posts return to the same Wait and preserve feedback received at the Gate", async (t) => {
  const { workspace, queue, until, emit, request, time, readiness } = mergeWait(t);
  const { id } = await queue("app#1");
  await until(id, (r) => r.poll?.result === "open");
  writeFileSync(
    join(workspace, "draft"),
    JSON.stringify({
      items: [
        {
          id: "reply",
          target: { kind: "github-pr-comment", locator: "example/app#12" },
          content: "Fixed",
          why: "Feedback",
        },
      ],
    }),
  );
  readiness(head, false, true);
  await emit(id, "check", "ci-failed");
  const gate = await until(id, (r) => r.batch?.phase === "preview");
  await emit(id, "follow-up");
  writeFileSync(
    join(workspace, "report"),
    JSON.stringify({
      status: "done",
      produced: [],
      posted: [{ id: "reply", url: "https://github.com/example/app/pull/12#issuecomment-1" }],
      missing: [],
    }),
  );
  await request("POST", `/gate/${id}`, {
    generation: gate.generation,
    action: "approve",
    items: [{ id: "reply", include: true }],
  });
  const resumed = await until(id, (r) => r.status === "wait" && r.step === "repair.1.post");
  assert.equal(resumed.hold?.active, undefined);
  assert.deepEqual(resumed.hold?.pending?.[0]?.ids, ["follow-up"]);
  time(5);
  const after = await until(id, (r) => r.status === "wait" && r.step === "respond.1");
  assert.match(defined(after.steps.at(-1)).prompt, /repair\.1\.post\/HANDOFF\.md/);
});
