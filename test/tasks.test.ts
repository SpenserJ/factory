import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { fixture } from "./fixture.ts";

test("concurrent queue reserves one canonical key across restart until removed", async (t) => {
  const { cli } = fixture(t);
  const queue = (issue: string) => cli("queue", "dev", issue, "--paused");
  const attempts = await Promise.allSettled([queue("app#1"), queue("Example/App#1")]);
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  await cli("stop");
  await assert.rejects(queue("https://github.com/example/app/issues/1"), /already paused/i);
  const [request] = JSON.parse((await cli("list")).stdout);
  assert.deepEqual(request.key, { issue: "example/app#1" });
  await cli("remove", request.id);
  assert.deepEqual(JSON.parse((await cli("list")).stdout), []);
  await queue("app#1");
});

test("setup errors preserve only a previously paused request", async (t) => {
  const { cli, home } = fixture(t);
  const missing = join(home, "missing");
  await assert.rejects(cli("queue", "dev", "app#1", "--workspace", missing), /ENOENT/);
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#1")).stdout);
  await assert.rejects(cli("start", paused.id, "--workspace", missing), /ENOENT/);
  await cli("stop");
  const [retained] = JSON.parse((await cli("list")).stdout);
  assert.equal(retained.id, paused.id);
  assert.match(retained.error, /ENOENT/);
});

test("concurrent kickoff excludes the same Task but never waits for another Task to finish", async (t) => {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  const next = adopt();
  const queue = (issue: string) => cli("queue", "dev", issue, "--workspace", workspace);
  const attempts = await Promise.allSettled([queue("app#1"), queue("Example/App#1")]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  await assert.rejects(queue("app#1"), /in progress/i);
  const paused = JSON.parse((await cli("queue", "--paused", "dev", "app#2", "--workspace", next.workspace)).stdout);
  writeFileSync(join(next.workspace, "reject"), "");
  await assert.rejects(cli("start", paused.id), /Session refused/);
  assert.match(JSON.parse((await cli("list")).stdout)[1].error, /Session refused/);
  const other = adopt();
  const started = await cli("start", paused.id, "--workspace", other.workspace);
  assert.equal(JSON.parse(started.stdout).error, undefined);
  assert.deepEqual(
    JSON.parse((await cli("list")).stdout).map((r: { status: string }) => r.status),
    ["running", "running"],
  );
});
