import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { join } from "node:path";
import test from "node:test";
import { dev, fixture } from "./fixture.ts";

test("context PRs survive paused Start, consecutive Steps and Retry after Pipeline removal", async (t) => {
  const { read, cli, adopt, configure, home } = fixture(t);
  const { workspace } = adopt();
  const gh = join(home, "gh");
  const valid = readFileSync(gh, "utf8");
  configure({ dev: { ...dev, repos: ["example/app", "https://github.com/other/lib/pull/7"] } });
  const { id } = JSON.parse((await cli("queue", "--paused", "dev", "app#1", "--workspace", workspace)).stdout);
  await cli("stop");
  configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "check", prompt: "/check" }] } });
  writeFileSync(gh, "#!/bin/sh\necho unavailable >&2\nexit 1\n");
  await assert.rejects(cli("start", id), /other\/lib#7.*unavailable/s);
  writeFileSync(gh, valid);
  await cli("start", id);
  const show = () => read("show", id);
  writeFileSync(gh, "#!/bin/sh\necho unavailable >&2\nexit 1\n");
  writeFileSync(join(workspace, "finish"), "");
  for (let i = 0; i < 60 && (await show()).status === "running"; i++) await wait(50);
  const lookupFailed = await show();
  assert.equal(lookupFailed.status, "failed");
  assert.match(lookupFailed.error, /PR verification failed: Cannot verify other\/lib#7/);
  assert.doesNotMatch(lookupFailed.error, /Copilot Session failed/);
  assert.equal(lookupFailed.steps[1].sessionId, undefined);
  await cli("stop");
  writeFileSync(gh, valid);
  writeFileSync(
    gh,
    `#!/bin/sh\necho '{"number":7,"base":{"repo":{"full_name":"other/lib"}},"head":{"repo":{"full_name":"fork/lib"}}}'\n`,
  );
  writeFileSync(join(workspace, "finish"), "");
  for (let i = 0; i < 60 && (await show()).status === "running"; i++) await wait(50);
  const failed = await show();
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /other\/lib#7/);
  assert.equal(failed.steps[1].sessionId, undefined);
  await cli("stop");
  configure({});
  await assert.rejects(cli("retry", id), /other\/lib#7/);
  writeFileSync(gh, valid);
  await cli("retry", id);
  for (let i = 0; i < 60 && (await show()).status === "running"; i++) await wait(50);
  assert.equal((await show()).status, "done");
});

test("history without a PR snapshot is readable but cannot resume", async (t) => {
  const { cli, adopt, home } = fixture(t);
  const { workspace } = adopt();
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  await cli("stop");
  const path = join(home, "runs", `${id}.json`);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  delete saved.kickoff.pulls;
  writeFileSync(path, JSON.stringify(saved));
  assert.equal(JSON.parse((await cli("show", id)).stdout).id, id);
  await assert.rejects(cli("retry", id), /fresh Run/);
});

test("restart skips malformed and older Runs without rewriting them or hiding valid Runs", async (t) => {
  const { cli, adopt, home } = fixture(t);
  const { workspace, sha } = adopt();
  const id = crypto.randomUUID();
  const log = join(home, "runs", `${id}.jsonl`);
  mkdirSync(join(home, "runs"));
  writeFileSync(log, "");
  const older = JSON.stringify({
    id,
    workspace,
    log,
    startingSha: sha,
    status: "failed",
    sessionId: "old",
    step: "implement",
    pipeline: "dev",
    params: { issue: "example/app#1" },
    key: { issue: "example/app#1" },
  });
  const path = join(home, "runs", `${id}.json`);
  const broken = join(home, "runs", "broken.json");
  writeFileSync(path, older);
  writeFileSync(broken, "{");
  const valid = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  await cli("stop");
  const { stdout, stderr } = await cli("list");
  assert.ok(stderr.includes(path));
  assert.ok(stderr.includes(broken));
  const runs = JSON.parse(stdout);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, valid.id);
  assert.equal(readFileSync(path, "utf8"), older);
  assert.equal(readFileSync(broken, "utf8"), "{");
});

test("starting a paused requeue preserves the skipped Run and its Workspace outputs", async (t) => {
  const { cli, adopt, home } = fixture(t);
  const { workspace } = adopt();
  const first = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  await cli("cancel", first.id);
  const older = (await cli("show", first.id)).stdout;
  await cli("queue", "--paused", "dev", "app#1");
  await cli("stop");
  const path = join(home, "runs", `${first.id}.json`);
  writeFileSync(path, older);
  const brief = join(workspace, `.factory/runs/${first.id}/BRIEF.md`);
  writeFileSync(brief, "original");
  const next = JSON.parse((await cli("start", first.id)).stdout);
  assert.equal(next.number, 2);
  assert.notEqual(next.runId, first.runId);
  assert.equal(readFileSync(path, "utf8"), older);
  assert.equal(readFileSync(brief, "utf8"), "original");
});

test("Retry after restart and process loss keeps each attempt and the original inputs", async (t) => {
  const { read, cli, adopt, configure } = fixture(t);
  const { workspace } = adopt();
  const { id } = JSON.parse((await cli("queue", "dev", "app#2", "--workspace", workspace)).stdout);
  assert.equal((await read("show", id)).workspaceOwnership, "adopted");
  const show = () => read("show", id);
  for (let i = 0; i < 20 && !(await show()).output; i++) await wait(50);
  await cli("stop");
  const first = await show();
  assert.match(first.handoff, /Daemon restarted/);
  configure({});
  writeFileSync(join(workspace, "edit"), "keep me");
  writeFileSync(join(workspace, "finish"), "exit");
  writeFileSync(join(workspace, "retry"), first.error);
  await cli("retry", id);
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50);
  const second = await show();
  assert.equal(second.status, "failed");
  assert.equal(second.output, "Working now");
  assert.notEqual(second.sessionId, first.sessionId);
  writeFileSync(join(workspace, "retry"), second.error);
  writeFileSync(join(workspace, "finish"), "");
  await cli("retry", id);
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50);
  const done = await show();
  assert.equal(done.status, "done");
  assert.deepEqual(
    done.attempts.map((a: typeof first) => a.log),
    [first.log, second.log],
  );
  assert.equal(done.attempts[0].handoff, first.handoff);
  assert.equal(readFileSync(join(workspace, "edit"), "utf8"), "keep me");
  await assert.rejects(cli("retry", id), /failed/i);
});

test("Stop Step interrupts a pending Question without stopping the daemon", async (t) => {
  const { read, cli, adopt } = fixture(t);
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), "idle");
  const { id } = JSON.parse((await cli("queue", "dev", "app#2", "--workspace", workspace)).stdout);
  const show = () => read("show", id);
  for (let i = 0; i < 20 && (await show()).status === "running"; i++) await wait(50);
  assert.equal((await show()).status, "waiting");
  await cli("stop-step", id);
  const result = await show();
  assert.equal(result.status, "failed");
  assert.match(result.error, /stopped/i);
  assert.equal(result.questions, undefined);
  await assert.rejects(cli("stop-step", id), /not running/i);
});

test("Clear resumes the blocked Step and passes its successful attempt to the next Step", async (t) => {
  const { read, cli, adopt, configure } = fixture(t);
  const { workspace } = adopt();
  configure({
    dev: {
      ...dev,
      items: [
        ...dev.items,
        { kind: "step", name: "review", prompt: "/review", model: "sonnet", skipHandoffs: ["implement"] },
        { kind: "step", name: "finish", prompt: "/finish" },
      ],
    },
  });
  writeFileSync(join(workspace, "finish"), "");
  writeFileSync(join(workspace, "block-review"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#8", "--workspace", workspace)).stdout);
  async function settled() {
    for (let i = 0; i < 20; i++) {
      const run = await read("show", id);
      if (run.status !== "running") return run;
      await wait(50);
    }
    assert.fail("Pipeline did not settle");
  }
  const blocked = await settled();
  assert.equal(blocked.step, "review");
  assert.equal(blocked.status, "blocked");
  await cli("stop");
  configure({});
  renameSync(join(workspace, "block-review"), join(workspace, "cleared"));
  await cli("clear", id);
  const done = await settled();
  assert.equal(done.status, "done");
  const [implement, review, finish] = done.steps;
  assert.equal(implement.sessionId, blocked.steps[0].sessionId);
  assert.equal(review.attempts[0].log, blocked.log);
  assert.equal(review.output, "Read blocked Handoff");
  assert.equal(review.model, "sonnet");
  assert.ok(!review.prompt.includes(`${implement.folder}/implement/`));
  assert.ok(!finish.prompt.includes(`${blocked.folder}/review/`));
  assert.ok(finish.prompt.includes(`${review.folder}/review/HANDOFF.md`));
  assert.ok(finish.prompt.includes(`${review.folder}/review/TRANSCRIPT.md`));
});
