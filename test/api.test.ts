import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { fixture } from "./fixture.ts";

test("missing GitHub fixtures fail closed instead of using a host CLI", (t) => {
  const { home, env } = fixture(t, "process");
  unlinkSync(join(home, "gh"));
  const path = execFileSync("/bin/sh", ["-c", "command -v gh"], { env, encoding: "utf8" }).trim();
  assert.equal(path, join(import.meta.dirname, "bin/gh"));
  assert.throws(() => execFileSync(path, ["api", "user"], { env, stdio: "pipe" }), /Missing simulated GitHub/);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
});

test("LAN and loopback use direct URLs but reject cross-origin requests", async (t) => {
  const { home, cli } = fixture(t, "process");
  writeFileSync(join(home, "lan-ip"), "192.168.200.198\n");
  const link = new URL((await cli("open", "--lan")).stdout.trim());
  assert.equal(link.hostname, "192.168.200.198");
  assert.equal(link.href, `${link.origin}/`);
  const local = (await cli("open", "--print")).stdout.trim();
  assert.equal(local, `http://127.0.0.1:${link.port}/`);
  const response = await fetch(local, { redirect: "manual" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("set-cookie"), false);
  assert.equal((await fetch(local, { headers: { origin: link.origin } })).status, 403);
  assert.equal((await fetch(`${local}stop`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${local}tasks`)).status, 200);
});

test("foreground serve authenticates requests and revalidates input", { timeout: 10000 }, async (t) => {
  const { env, cli, home } = fixture(t, "process");
  const server = spawn(process.execPath, ["cli/main.ts", "serve"], { env });
  const [line] = await once(server.stdout, "data");
  const origin = String(line).trim().split(" ").at(-1);
  const path = join(home, "token");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const authorization = `Bearer ${readFileSync(path, "utf8")}`;
  const url = `${origin}/paused`;
  assert.equal((await fetch(url, { headers: { authorization, origin: "https://example.org" } })).status, 403);
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ pipeline: "dev", args: ["bad"] }),
  });
  assert.equal(response.status, 400);
  assert.deepEqual(JSON.parse((await cli("list")).stdout), []);
  const exited = once(server, "exit");
  await cli("stop");
  assert.equal((await exited)[0], 0);
});
