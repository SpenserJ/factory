import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { commands } from "../cli/commands.ts";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { daemonPort } from "../shared/port.ts";

export const dev = {
  params: { issue: { type: "work-item" }, note: { type: "string", required: false } },
  repos: ["example/app"],
  brief: "Fix {{.issue}}",
  items: [{ kind: "step", name: "implement", prompt: "/implement" }],
};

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
if (process.argv[1]?.endsWith(".test.ts") || process.argv[1]?.endsWith("/demo.ts"))
  after(async () => {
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
    const [result, [status]] = await Promise.all([
      request(method, path),
      once(worker, "message", { signal: AbortSignal.timeout(8000) }),
    ]);
    assert.equal(status, "stopped");
    await idle?.terminate();
    idle = worker;
    running = undefined;
    worker = undefined;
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
    if (args[0] === "stop") await t.waitFor(() => assert.ok(!existsSync(token)));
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
  t.after(async () => {
    try {
      if (worker && existsSync(token)) await api("POST", "/stop");
      else if (existsSync(token)) await request("POST", "/stop").catch(() => instance.cli("stop"));
    } finally {
      await worker?.terminate();
      rmSync(home, { recursive: true, maxRetries: 3 });
    }
  });
  return { ...instance, cli, read, request, setTime };
}

function stubGitHub(home: string) {
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
case "$*" in
  config*) echo https ;;
  "api --hostname github.com repos/"*)
    repo=$(echo "$4" | cut -d/ -f2,3)
    printf '{"number":%s,"base":{"repo":{"full_name":"%s"}},"head":{"repo":{"full_name":"%s"}}}\\n' "$(basename "$4")" "$repo" "$repo" ;;
  "api --paginate --slurp "*) echo "[[\\"$4\\"]]" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
}

export function preview(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "factory-checkout-")));
  const script = fileURLToPath(new URL("dev.ts", import.meta.url));
  const env = offline(cwd);
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, [script, ...args], { cwd, env, timeout: 15000 });
  t.after(async () => {
    await cli("stop");
    rmSync(cwd, { recursive: true });
  });
  return { cli, cwd, script, env };
}

function offline(home: string): NodeJS.ProcessEnv {
  const guard = fileURLToPath(new URL("./bin", import.meta.url));
  return {
    HOME: home,
    GH_CONFIG_DIR: join(home, ".gh"),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: `${home}:${guard}:${process.env.PATH}`,
    ...(process.env.NODE_COMPILE_CACHE && { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE }),
    ...(process.env.TZ && { TZ: process.env.TZ }),
  };
}

export function simulated(home: string) {
  const env: NodeJS.ProcessEnv = { ...offline(home), FACTORY_HOME: home, FACTORY_UI: "test" };
  const script = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [script, ...args], { env, timeout: 8000 });
  function configure(pipelines: object, snippets = {}, defaultModel?: string, triggers = {}) {
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        defaultOwner: "example",
        defaultModel,
        pipelines,
        snippets,
        triggers,
        workspacesRoot: join(home, "factory workspaces"),
      }),
    );
  }
  function adopt(workspace = realpathSync(mkdtempSync(join(home, "workspace-")))) {
    const executable = join(home, "copilot");
    copyFileSync(new URL("copilot.mjs", import.meta.url), executable);
    chmodSync(executable, 0o700);
    const cwd = join(workspace, "example/app");
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    if (!existsSync(cwd)) {
      mkdirSync(cwd, { recursive: true });
      git("init", "-q");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "--no-gpg-sign",
        "--allow-empty",
        "-m",
        "initial",
      );
    }
    return { workspace, sha: git("rev-parse", "HEAD") };
  }
  function suite() {
    const { workspace, sha } = adopt(join(home, "seed"));
    stubGitHub(home);
    const executable = join(home, "workspaces");
    copyFileSync(new URL("workspaces.mjs", import.meta.url), executable);
    chmodSync(executable, 0o700);
    Object.assign(env, { SEED: workspace });
    return { root: join(home, "factory workspaces"), sha };
  }
  return { home, cli, configure, env, adopt, suite };
}
