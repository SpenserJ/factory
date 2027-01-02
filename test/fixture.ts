import { waitFor } from "./wait-for.ts";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { commands } from "../cli/commands.ts";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, type TestContext } from "vitest";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { daemonPort } from "../shared/port.ts";

import { dev, offline, simulated, stubGitHub } from "./simulated.ts";
export { dev, simulated };

function fixtureHome() {
  // Probe in a child so fixture setup stays synchronous and the real CLI still starts the daemon.
  const probe = `
    const server = require("node:net").createServer();
    server.on("error", (error) => {
      if (error.code !== "EADDRINUSE") throw error;
      process.exitCode = 2;
    });
    server.listen(Number(process.argv[1]), "127.0.0.1", () => server.close());
  `;
  for (let attempt = 0; attempt < 5; attempt++) {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "factory-")));
    const result = spawnSync(process.execPath, ["-e", probe, String(daemonPort(home))]);
    if (result.status === 0) return home;
    rmdirSync(home);
    if (result.status !== 2) throw result.error ?? Error(result.stderr.toString());
  }
  throw Error("Could not find a free fixture daemon port");
}

export function daemonRequest(home: string, method: string, path: string, body?: object) {
  return fetch(`http://127.0.0.1:${daemonPort(home)}${path}`, {
    method,
    body: JSON.stringify(body),
    headers: { authorization: `Bearer ${readFileSync(join(home, "token"), "utf8")}` },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
}

let idle: Worker | undefined;
afterAll(async () => {
  await idle?.terminate();
});

export function fixture(t: TestContext, mode: "worker" | "process" = "worker") {
  const home = fixtureHome();
  const instance = simulated(home);
  const token = join(home, "token");
  const clock = new BigInt64Array(new SharedArrayBuffer(8));
  const setTime = (ms: number) => Atomics.store(clock, 0, BigInt(ms));
  let running: Promise<void> | undefined;
  let worker: Worker | undefined;
  const expectedDiagnostics: RegExp[] = [];
  function expectDaemonDiagnostic(pattern: RegExp) {
    expectedDiagnostics.push(pattern);
  }
  async function start() {
    const daemon =
      idle ??
      new Worker(new URL("./worker.mjs", import.meta.url), {
        env: instance.env,
        workerData: { reuse: true },
        stdout: true,
        execArgv: [],
      });
    idle = undefined;
    worker = daemon;
    daemon.postMessage({ env: instance.env, clock });
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(8000)]);
    try {
      await Promise.race([
        once(daemon.stdout, "data", { signal }),
        once(daemon, "error", { signal }).then(([error]) => {
          throw error;
        }),
      ]);
    } finally {
      cancel.abort();
    }
  }
  async function api(method: string, path: string, body?: object) {
    if (path === "/stop" && !running) return;
    running ??= start();
    await running;
    if (path !== "/stop") return request(method, path, body);
    assert.ok(worker);
    const [result, [diagnostics]] = await Promise.all([
      request(method, path),
      once(worker, "message", { signal: AbortSignal.timeout(8000) }),
    ]);
    await idle?.terminate();
    idle = worker;
    running = undefined;
    worker = undefined;
    for (const error of diagnostics) {
      const expected = expectedDiagnostics.shift();
      assert.ok(expected, `Unexpected daemon diagnostic: ${error}`);
      assert.match(error, expected);
    }
    return result;
  }
  async function cli(...args: string[]) {
    if (mode === "worker") {
      let stdout = "";
      let stderr = "";
      const output = {
        writeOut: (text: string) => {
          stdout += text;
        },
        writeErr: (text: string) => {
          stderr += text;
        },
      };
      try {
        await commands(api, { output }).parseAsync(args, { from: "user" });
      } catch (error) {
        if (!(error instanceof Error && "exitCode" in error)) throw error;
        if (error.exitCode !== 0) throw Object.assign(error, { code: error.exitCode, stdout, stderr });
      }
      return { stdout, stderr };
    }
    const result = await instance.cli(...args);
    // /stop responds before shutdown removes the token that read() uses to detect a running daemon.
    if (args[0] === "stop") await waitFor(() => assert.ok(!existsSync(token)));
    return result;
  }
  async function request(method: string, path: string, body?: object) {
    const response = await daemonRequest(home, method, path, body);
    const result = await response.json();
    if (!response.ok) throw Error(String(result));
    return result;
  }
  async function read(...args: ["show", string] | ["list"] | ["triggers"]) {
    // Start on demand, then poll the running daemon directly.
    if (!existsSync(token)) return JSON.parse((await cli(...args)).stdout);
    if (args[0] === "show") return request("GET", `/runs/${encodeURIComponent(args[1])}`);
    return request("GET", args[0] === "list" ? "/tasks" : "/triggers");
  }
  stubGitHub(home);
  instance.configure({ dev });
  t.onTestFinished(async () => {
    try {
      if (worker && existsSync(token)) await api("POST", "/stop");
      else if (existsSync(token)) await request("POST", "/stop").catch(() => instance.cli("stop"));
    } finally {
      await worker?.terminate();
      rmSync(home, { recursive: true, maxRetries: 3 });
    }
    assert.deepEqual(expectedDiagnostics, [], "Missing expected daemon diagnostic");
  });
  return { ...instance, cli, read, request, setTime, expectDaemonDiagnostic };
}

export function preview(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "factory-checkout-")));
  const script = fileURLToPath(new URL("dev.ts", import.meta.url));
  const env = offline(cwd);
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, [script, ...args], { cwd, env, timeout: 15000 });
  t.onTestFinished(async () => {
    await cli("stop");
    rmSync(cwd, { recursive: true });
  });
  return { cli, cwd, script, env };
}
