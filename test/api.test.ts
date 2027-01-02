import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "./fixture.ts";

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
