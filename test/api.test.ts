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

test("loopback works without a connected LAN and rejects cross-origin requests", async (t) => {
  const { home, cli } = fixture(t, "process");
  writeFileSync(join(home, "lan-subnet"), "192.0.2.0/24\n");
  await assert.rejects(cli("open", "--lan"), /No active interface/);
  const local = (await cli("open", "--print")).stdout.trim();
  assert.equal(local, `http://127.0.0.1:${new URL(local).port}/`);
  const response = await fetch(local, { redirect: "manual" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("set-cookie"), false);
  const localhost = `http://localhost:${new URL(local).port}`;
  assert.equal((await fetch(localhost)).status, 200);
  assert.equal((await fetch(`${localhost}/tasks`, { headers: { origin: localhost } })).status, 200);
  assert.equal((await fetch(localhost, { headers: { origin: new URL(local).origin } })).status, 403);
  assert.equal((await fetch(local, { headers: { origin: "http://192.0.2.1" } })).status, 403);
  assert.equal((await fetch(`${local}stop`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${local}tasks`)).status, 200);
});

// Only expose a test daemon on a network explicitly trusted by the tester.
const trustedSubnet = process.env.FACTORY_TEST_LAN_SUBNET;
test.skipIf(!trustedSubnet)("the printed LAN URL serves the dashboard and Tasks", async (t) => {
  assert.ok(trustedSubnet);
  const { home, cli } = fixture(t, "process");
  writeFileSync(join(home, "lan-subnet"), trustedSubnet);
  const link = new URL((await cli("open", "--lan")).stdout.trim());
  assert.equal(link.href, `${link.origin}/`);
  assert.ok(link.hostname.startsWith(trustedSubnet.slice(0, -4)));
  assert.equal((await fetch(link, { redirect: "manual" })).status, 200);
  assert.equal((await fetch(new URL("/tasks", link))).status, 200);
  assert.equal((await fetch(link, { headers: { origin: `http://127.0.0.1:${link.port}` } })).status, 403);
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
