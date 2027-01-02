import { registerHooks, syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import { simulate } from "./copilot.mjs";
import { format, promisify } from "node:util";
import { join } from "node:path";
import { github } from "./trigger-github.mjs";
import { workspaces } from "./workspaces.mjs";

const original = childProcess.execFile;
const execute = promisify(original);
childProcess.execFile = Object.assign((...args) => original(...args), {
  [promisify.custom]: async (command, args, options) => {
    if (command === "gh" && process.env.FACTORY_TEST_TRIGGERS) return github(args, options);
    if (command === "workspaces" && process.env.SEED) {
      options.signal?.throwIfAborted();
      return { stdout: workspaces(args, options.env, options.cwd) };
    }
    if (["gh", "acli", "workspaces"].includes(command)) command = join(process.env.FACTORY_HOME, command);
    return execute(command, args, options);
  },
});
// Keep the production ACP streams and MCP endpoint, without a pair of Node processes per Step.
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (command !== "copilot") return spawn(command, args, options);
  const stop = new AbortController();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill });
  function kill() {
    stop.abort();
    stdin.end();
  }
  options.signal.addEventListener("abort", kill, { once: true });
  simulate(options.cwd, args, stdin, stdout, randomUUID(), stop.signal)
    .catch((error) => {
      if (!stop.signal.aborted) child.emit("error", error);
    })
    .finally(() => {
      options.signal.removeEventListener("abort", kill);
      stdout.end();
      child.emit("close");
    });
  return child;
};
if (!workerData?.reuse) {
  console.error = (...args) => parentPort.postMessage(format(...args));
  syncBuiltinESMExports();
  await import("../daemon/main.ts");
} else {
  // Cache dependencies, but give each startup fresh daemon modules and home-bound paths.
  const daemon = new URL("../daemon/", import.meta.url).href;
  const local = new URL("../shared/local.ts", import.meta.url).href;
  let generation = 0;
  registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (result.url === local || (result.url.startsWith(daemon) && result.url.endsWith(".ts")))
        return { ...result, url: `${result.url}?startup=${generation}` };
      return result;
    },
  });
  const now = Date.now;
  const sleep = timers.setTimeout;
  parentPort.on("message", async ({ env, clock }) => {
    const diagnostics = [];
    console.error = (...args) => diagnostics.push(format(...args));
    console.warn = (...args) => diagnostics.push(`Warning: ${format(...args)}`);
    generation++;
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    const timed = Atomics.load(clock, 0) !== 0n;
    Date.now = timed ? () => Number(Atomics.load(clock, 0)) : now;
    timers.setTimeout = timed ? (ms, ...args) => sleep(Math.min(ms, 20), ...args) : sleep;
    syncBuiltinESMExports();
    await import("../daemon/main.ts");
    // Wait for shutdown to drain all Sessions, sockets and child processes before reusing the thread.
    process.once("beforeExit", () => {
      parentPort.ref();
      process.removeAllListeners("SIGINT");
      process.removeAllListeners("SIGTERM");
      parentPort.postMessage(diagnostics);
    });
    parentPort.unref();
  });
}
