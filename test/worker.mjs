import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import { workerData } from "node:worker_threads";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import { simulate } from "./copilot.mjs";
import { promisify } from "node:util";
import { github } from "./trigger-github.mjs";

const clock = workerData;
if (process.env.FACTORY_TEST_TRIGGERS) {
  const original = childProcess.execFile;
  const execute = promisify(original);
  childProcess.execFile = Object.assign((...args) => original(...args), {
    [promisify.custom]: (command, args, options) =>
      command === "gh" ? github(args, options) : execute(command, args, options),
  });
}
if (clock && Atomics.load(clock, 0)) {
  Date.now = () => Number(Atomics.load(clock, 0));
  const sleep = timers.setTimeout;
  timers.setTimeout = (ms, ...args) => sleep(Math.min(ms, 20), ...args);
}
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
syncBuiltinESMExports();
await import("../daemon/main.ts");
