import { existsSync } from "node:fs";
import type { Worker, WorkerOptions } from "node:worker_threads";
import { expect, test, vi } from "vitest";
import { withDaemon } from "./daemon.ts";

let script: string | undefined;
let firstWorker: Worker;
let firstHome: string;

vi.mock(import("node:worker_threads"), async (original) => {
  const { Worker } = await original();
  return {
    Worker: class extends Worker {
      constructor(url: URL, options: WorkerOptions) {
        super(script ?? url, { ...options, eval: !!script });
        if (!script) return;
        script = undefined;
        if (typeof options.env !== "object" || !options.env.FACTORY_HOME) throw Error("Missing fixture home");
        firstHome = options.env.FACTORY_HOME;
        firstWorker = this;
      }
    },
  };
});

test("a busy port retries startup with a fresh home before calling the test", async () => {
  script = `throw Object.assign(Error("busy"), { code: "EADDRINUSE" })`;
  const home = await withDaemon(async (daemon) => {
    expect(await daemon.request("GET", "/tasks")).toEqual([]);
    return daemon.home;
  });
  expect(firstHome).not.toBe(home);
  expect(existsSync(firstHome)).toBe(false);
});

test("a crash after readiness preserves both the callback and worker errors", async () => {
  script = `require("node:worker_threads").parentPort.once("message", () => { throw Error("worker failed") }); console.log("ready")`;
  await expect(
    withDaemon(async () => {
      firstWorker.postMessage("crash");
      await new Promise((resolve) => firstWorker.once("exit", resolve));
      throw Error("callback failed");
    }),
  ).rejects.toMatchObject({ errors: [Error("callback failed"), Error("worker failed")] });
});
