import { once } from "node:events";
import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect } from "vitest";
import { daemonRequest, dev, simulated } from "./fixture.ts";

type Daemon = Omit<ReturnType<typeof daemonFixture>, "env">;

export async function withDaemon<T>(use: (daemon: Daemon) => Promise<T>, pipelines: object = { dev }) {
  for (let attempt = 1; ; attempt++) {
    using directory = mkdtempDisposableSync(join(tmpdir(), "factory-"));
    const { env, ...daemon } = daemonFixture(realpathSync(directory.path), pipelines);
    // A worker gives module-scoped daemon state and child tools a private environment.
    const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
      env,
      stdout: true,
      execArgv: [],
    });
    const errors: string[] = [];
    worker.on("message", (error) => errors.push(error));
    const exit = once(worker, "exit").then(([code]) => code);
    try {
      try {
        await Promise.race([
          once(worker.stdout, "data", { signal: AbortSignal.timeout(4000) }),
          exit.then((code) => {
            throw Error(`Daemon exited during startup (${code})`);
          }),
        ]);
      } catch (error) {
        if (attempt < 3 && error instanceof Error && "code" in error && error.code === "EADDRINUSE") continue;
        throw error;
      }
      const [result] = await Promise.allSettled([Promise.resolve().then(() => use(daemon))]);
      try {
        if (worker.threadId === -1) throw Error(`Daemon exited unexpectedly (${await exit})`);
        const [code] = await Promise.race([
          Promise.all([exit, daemon.request("POST", "/stop")]),
          once(AbortSignal.timeout(4000), "abort").then(() => {
            throw Error("Daemon shutdown timed out");
          }),
        ]);
        expect(code).toBe(0);
        expect(errors).toEqual([]);
      } catch (error) {
        if (result.status === "rejected") {
          throw new AggregateError([result.reason, error], "Test and daemon shutdown failed");
        }
        throw error;
      }
      if (result.status === "rejected") throw result.reason;
      return result.value;
    } finally {
      await worker.terminate();
    }
  }
}

function daemonFixture(home: string, pipelines: object) {
  const { configure, suite, adopt, env } = simulated(home);
  configure(pipelines);
  suite();
  async function request(method: string, path: string, body?: object, status = 200) {
    const response = await daemonRequest(home, method, path, body);
    const result = await response.json();
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  }
  return { home, adopt, configure, env, request };
}
