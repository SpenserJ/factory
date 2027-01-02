import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { setTimeout as wait } from "node:timers/promises";
import { dev, fixture } from "./fixture.ts";

async function settled(read: ReturnType<typeof fixture>["read"], id: string) {
  for (let i = 0; i < 20; i++) {
    const run = await read("show", id);
    if (run.status !== "running") return run;
    await wait(50);
  }
  assert.fail("Run did not settle");
}

test("re-queue skips failed and cancelled Runs, keeping files, edits and history across restart", async (t) => {
  const { read, cli, adopt } = fixture(t);
  const { workspace } = adopt();
  const finish = join(workspace, "finish");
  writeFileSync(finish, "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const first = await settled(read, id);
  assert.equal(first.status, "done");
  const dir = `${first.folder}/implement`;
  writeFileSync(join(workspace, dir, "FINDINGS.json"), "[]");
  const edit = join(workspace, "example/app/local");
  writeFileSync(edit, "keep");
  writeFileSync(finish, "failed");
  await cli("queue", "dev", "app#1");
  const second = await settled(read, id);
  assert.equal(second.status, "failed");
  assert.notEqual(first.log, second.log);
  writeFileSync(finish, "native");
  await cli("queue", "--paused", "dev", "app#1");
  await cli("stop");
  await assert.rejects(cli("retry", id), /queued/);
  await cli("start", id);
  assert.equal((await settled(read, id)).status, "waiting");
  const cancelled = JSON.parse((await cli("cancel", id)).stdout);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.questions, undefined);
  assert.equal(cancelled.handoff, undefined);
  assert.ok(!existsSync(join(workspace, cancelled.folder, "implement/FAILED.md")));
  await cli("stop");
  writeFileSync(finish, "");
  const next = JSON.parse((await cli("queue", "dev", "Example/App#1")).stdout);
  assert.equal(next.id, id);
  assert.equal(next.number, 4);
  assert.equal(next.workspace, workspace);
  const prompt = next.steps[0].prompt;
  assert.ok(prompt.includes(`${dir}/HANDOFF.md`) && prompt.includes(`${dir}/FINDINGS.json`));
  assert.ok(!prompt.includes(second.folder) && !prompt.includes(cancelled.folder));
  assert.equal((await settled(read, id)).status, "done");
  assert.equal(readFileSync(edit, "utf8"), "keep");
  assert.equal(readFileSync(join(workspace, dir, "HANDOFF.md"), "utf8"), first.handoff);
  const tasks = JSON.parse((await cli("list")).stdout);
  assert.equal(tasks.length, 1);
  assert.deepEqual(
    tasks[0].history.map((r: { status: string }) => r.status),
    ["cancelled", "failed", "done"],
  );
});

for (const barrier of [
  { kind: "gate", name: "post" },
  { kind: "wait", condition: "ci-passing" },
]) {
  test(`Cancel at a ${barrier.kind} after restart never starts the posting Step`, async (t) => {
    const { read, cli, adopt, configure } = fixture(t);
    const { workspace } = adopt();
    configure({
      dev: {
        ...dev,
        items: [
          ...(barrier.kind === "gate" ? dev.items : []),
          barrier,
          { kind: "step", name: "post", prompt: "/post" },
        ],
      },
    });
    if (barrier.kind === "gate")
      writeFileSync(
        join(workspace, "draft"),
        JSON.stringify({
          items: [
            { id: "post", target: { kind: "github-issue", locator: "example/app" }, content: "Update", why: "Report" },
          ],
        }),
      );
    writeFileSync(join(workspace, "finish"), "");
    const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
    const run = await settled(read, id);
    if (barrier.kind === "gate") assert.equal(run.batch.phase, "preview");
    else assert.equal(run.status, "wait");
    await cli("stop");
    await assert.rejects(cli("queue", "dev", "app#1"), /in progress/);
    await cli("cancel", id);
    assert.equal((await settled(read, id)).status, "cancelled");
    assert.ok(!existsSync(join(workspace, ".factory/runs", id, "steps/post")));
  });
}

test("a bare primary cannot stand in for another owner's missing review checkout", async (t) => {
  const { cli, adopt, configure } = fixture(t);
  const { workspace, sha } = adopt();
  const app = join(workspace, "app");
  renameSync(join(workspace, "example/app"), app);
  mkdirSync(join(workspace, ".workflows"));
  writeFileSync(join(workspace, ".workflows/workspace.json"), JSON.stringify({ defaultOwner: "example" }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: app, encoding: "utf8" }).trim();
  const branch = git("symbolic-ref", "HEAD");
  configure({ review: { ...dev, params: { issue: { type: "pr" } } } });
  await assert.rejects(
    cli("queue", "--workspace", workspace, "review", "https://github.com/other/app/pull/42"),
    /Missing review checkout: other\/app/,
  );
  assert.equal(git("symbolic-ref", "HEAD"), branch);
  assert.equal(git("rev-parse", "HEAD"), sha);
});

test("an adopted review fetches the keyed PR over SSH and never falls back to a fork", async (t) => {
  const { cli, adopt, configure, home } = fixture(t);
  const { workspace, sha } = adopt();
  const base = join(adopt().workspace, "example/app");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: join(workspace, "example/app"), encoding: "utf8" }).trim();
  git("remote", "add", "origin", ".");
  git("update-ref", "refs/pull/42/head", sha);
  git("config", `url.${base}.insteadOf`, "git@github.com:example/app.git");
  const gh = join(home, "gh");
  writeFileSync(gh, readFileSync(gh, "utf8").replace("echo https", "echo ssh"));
  configure({ review: { ...dev, params: { context: { type: "pr" }, issue: { type: "pr" } }, key: ["issue"] } });
  const queue = () =>
    cli(
      "queue",
      "--workspace",
      workspace,
      "review",
      "https://github.com/other/lib/pull/1",
      "https://github.com/Example/App/pull/42",
    );
  await assert.rejects(queue(), /refs\/pull\/42\/head/);
  assert.equal(git("rev-parse", "HEAD"), sha);
  const head = git(
    "-C",
    base,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit-tree",
    "HEAD^{tree}",
    "-m",
    "PR",
  );
  git("-C", base, "update-ref", "refs/pull/42/head", head);
  assert.equal(JSON.parse((await queue()).stdout).startingSha, head);
  assert.equal(git("remote", "get-url", "origin"), ".");
});

test("re-review fetches a rewritten head and current comments but refuses dirty checkouts", async (t) => {
  const { read, cli, suite, configure } = fixture(t);
  suite();
  configure({ review: { ...dev, params: { issue: { type: "pr" } }, repos: ["example/app", "{{.issue}}"] } });
  const queue = () => cli("queue", "review", "https://github.com/other/lib/pull/42");
  const { id, workspace, startingSha } = JSON.parse((await queue()).stdout);
  writeFileSync(join(workspace, "finish"), "");
  assert.equal((await settled(read, id)).status, "done");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: join(workspace, "app"), encoding: "utf8" }).trim();
  const head = git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit-tree",
    "HEAD^{tree}",
    "-m",
    "replacement",
  );
  git("update-ref", "refs/pull/42/head", head);
  const edit = join(workspace, "other/lib/edit");
  writeFileSync(edit, "keep");
  await assert.rejects(queue(), /local changes/);
  assert.equal(readFileSync(edit, "utf8"), "keep");
  unlinkSync(edit);
  const next = JSON.parse((await queue()).stdout);
  assert.equal(next.number, 2);
  assert.equal(next.startingSha, head);
  assert.equal(git("-C", "../other/lib", "rev-parse", "HEAD"), head);
  assert.ok(next.steps[0].prompt.includes(`full PR at ${head} and the delta since ${startingSha}`));
  assert.match(next.steps[0].prompt, /each head's changes from its own merge-base with the PR base branch/);
  assert.match(next.steps[0].prompt, /report the missing delta/);
  const comments = readFileSync(join(workspace, ".factory/runs", next.runId, "COMMENTS.json"), "utf8");
  assert.match(comments, /repos\/other\/lib\/pulls\/42\/comments/);
});

test("re-review after a cancelled review still receives current comments", async (t) => {
  const { read, cli, suite, configure } = fixture(t);
  suite();
  configure({ review: { ...dev, params: { issue: { type: "pr" } }, repos: ["example/app", "{{.issue}}"] } });
  const queue = () => cli("queue", "review", "https://github.com/other/lib/pull/42");
  const { id, workspace } = JSON.parse((await queue()).stdout);
  writeFileSync(join(workspace, "finish"), "native");
  assert.equal((await settled(read, id)).status, "waiting");
  await cli("cancel", id);
  const next = JSON.parse((await queue()).stdout);
  assert.ok(!next.steps[0].prompt.includes("Read-only inputs"));
  assert.ok(existsSync(join(workspace, ".factory/runs", next.runId, "COMMENTS.json")));
});
