import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { fixture, preview } from "./fixture.ts";

test("preview help leaves startup to serve and first open seeds only once", { timeout: 30000 }, async (t) => {
  const { cli, cwd, script, env } = preview(t);
  env.FACTORY_UI = "test";
  await cli("--help");
  assert.ok(!existsSync(join(cwd, ".factory-dev/token")));
  const child = spawn(process.execPath, [script, "serve"], { cwd, env, signal: t.signal });
  const exited = once(child, "exit");
  const [message] = await Promise.race([once(child.stdout, "data"), exited]);
  assert.match(String(message), /Listening on/);
  assert.deepEqual(JSON.parse((await cli("list")).stdout), []);
  await cli("stop");
  assert.equal((await exited)[0], 0);
  await cli("open", "--print");
  const [task] = JSON.parse((await cli("list")).stdout);
  assert.equal(task.params.issue, "example/app#1");
  await cli("remove", task.id);
  const other = fixture(t);
  const { workspace } = other.adopt();
  const { id, sessionId } = JSON.parse((await other.cli("queue", "dev", "app#2", "--workspace", workspace)).stdout);
  assert.ok(sessionId);
  await cli("stop");
  const running = await other.request("GET", `/runs/${id}`);
  assert.equal(running.status, "running");
  assert.equal(running.sessionId, sessionId);
  await cli("open", "--print");
  assert.deepEqual(JSON.parse((await cli("list")).stdout), []);
});

test("usage errors identify the problem and show relevant help before accessing daemon state", async (t) => {
  const { cli, env, home } = fixture(t);
  env.FACTORY_HOME = join(home, "unused");
  for (const [args, problem, usage] of [
    [[], /Commands:/, "Usage: factory "],
    [["bogus"], /bogus/, "Usage: factory "],
    [["list", "--paused"], /paused/, "factory list"],
    [["queue", "dev", "--params"], /--params/, "factory queue"],
    [["--paused", "queue", "dev"], /--paused/, "Usage: factory "],
    [["queue"], /not enough|missing/i, "factory queue"],
    [["start", "id", "--workspace"], /workspace/i, "factory start"],
    [["queue", "--workspace", "--paused", "dev"], /workspace/i, "factory queue"],
    [["queue", "dev", "--workspace", "-x"], /workspace/i, "factory queue"],
    [["show"], /not enough|missing/i, "factory show"],
    [["remove", "id", "extra"], /extra|too many/i, "factory remove"],
    [["stop", "extra"], /extra|too many/i, "factory stop"],
  ] as const) {
    await assert.rejects(cli(...args), (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error && "stdout" in error && "stderr" in error);
      assert.ok(typeof error.stderr === "string");
      assert.equal(error.code, 1);
      assert.equal(error.stdout, "");
      assert.match(error.stderr, problem);
      assert.ok(error.stderr.includes(usage), error.stderr);
      assert.match(error.stderr, /--help/);
      return true;
    });
  }
  assert.ok(!existsSync(env.FACTORY_HOME));
});

test("root and command help work without arguments or daemon startup", async (t) => {
  const { cli, home, env } = fixture(t);
  env.FACTORY_HOME = join(home, "unused");
  const commands = ["queue", "start", "open", "list", "show", "remove", "stop-step", "retry", "clear", "stop", "serve"];
  for (const flag of ["--help", "-h"]) {
    const root = await cli(flag);
    assert.equal(root.stderr, "");
    for (const command of commands) {
      assert.ok(root.stdout.includes(`  ${command} `));
      const { stdout, stderr } = await cli(command, flag);
      assert.equal(stderr, "");
      assert.ok(stdout.includes(`factory ${command}`));
      assert.match(stdout, /--help/);
      if (command === "open") assert.match(stdout, /--print/);
      if (command === "start" || command === "queue") assert.match(stdout, /--workspace/);
      if (command === "queue") {
        assert.match(stdout, /--paused/);
        assert.match(stdout, / -- /);
      }
    }
  }
  assert.ok(!existsSync(env.FACTORY_HOME));
});
