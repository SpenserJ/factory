import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { simulated } from "./fixture.ts";
import { epoch, pipelines, pull, rule } from "./trigger-fixture.ts";
import { defined } from "../shared/defined.ts";

const github = vi.fn<(path: string) => unknown[]>();
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), {
    [promisify.custom]: async (command: string, args: string[]) => {
      if (command !== "gh" || args[0] !== "api") throw Error(`Unexpected command: ${command}`);
      const pages = github(defined(args.at(-1)));
      return { stdout: pages.map((page) => `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(page)}`).join("\n") };
    },
  }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  github.mockReset();
});

async function selection(take: number | "all") {
  const directory = mkdtempDisposableSync(join(tmpdir(), "factory-"));
  const stop = new AbortController();
  onTestFinished(() => {
    stop.abort();
    directory.remove();
  });
  vi.resetModules();
  vi.stubEnv("FACTORY_HOME", directory.path);
  vi.useFakeTimers({ toFake: ["Date"], now: epoch });
  const { createTasks } = await import("../daemon/tasks.ts");
  const { createTriggers } = await import("../daemon/triggers.ts");
  const source = { cron: "* * * * *", timeZone: "UTC" };
  simulated(directory.path).configure(pipelines, {}, undefined, { next: { ...rule, source, take } });
  const tasks = createTasks(vi.fn(), stop.signal, vi.fn(), vi.fn(), vi.fn());
  tasks.restore();
  // Reserve real Task keys but stop at the queue boundary, before Workspace and Session startup.
  const triggers = createTriggers(
    { ...tasks, queue: (request, _pause, id) => tasks.queue(request, true, id) },
    stop.signal,
  );
  const pages: object[][] = [[]];
  const reviews: Record<number, object[][]> = {};
  const current: Record<number, object> = {};
  github.mockImplementation((path) => {
    if (path === "user") return [{ login: "Me" }];
    if (path.startsWith("repos/other/lib/pulls?")) return pages;
    const match = /^repos\/other\/lib\/pulls\/(\d+)(\/reviews\?)?/.exec(path);
    if (!match) throw Error(`Unexpected request: ${path}`);
    const number = Number(match[1]);
    return match[2] ? (reviews[number] ?? [[]]) : [current[number] ?? pull(number)];
  });
  triggers.list();
  async function tick() {
    vi.setSystemTime(Date.now() + 60000);
    const batch = defined(triggers.list().activations.at(-1));
    await vi.waitFor(() => expect(batch.result).not.toBe("pending"), { interval: 1 });
    return batch;
  }
  return { pages, reviews, current, tasks, triggers, tick };
}

test("scheduled take-two queues only the oldest eligible PRs", async () => {
  const { pages, tasks, tick } = await selection(2);
  pages[0] = [pull(9), pull(8), pull(7)];
  const batch = await tick();
  expect(batch.items?.map((item) => item.selection)).toEqual([7, 8]);
  expect(tasks.paused().map((task) => task.params.change)).toEqual(["other/lib#7", "other/lib#8"]);
});

test("take all finishes empty or queues every distinct eligible PR across pages", async () => {
  const { pages, reviews, tasks, tick } = await selection("all");
  expect(await tick()).toMatchObject({ result: "empty", items: [] });
  pages[0] = [{ ...pull(7), title: "x,HTTP/1.1 200 y" }, pull(4), pull(3), pull(6), pull(5)];
  pages.push([pull(1), pull(3), pull(2)]);
  reviews[2] = [[{ state: "APPROVED", user: { login: "me" } }]];
  const batch = await tick();
  expect(batch.items?.map((item) => [item.selection, item.result])).toEqual(
    [1, 3, 4, 5, 6, 7].map((n) => [n, "accepted"]),
  );
  expect(tasks.paused()).toHaveLength(6);
});

test("unknown eligibility holds the scan before freezing a short batch", async () => {
  const { pages, reviews, current, tasks, triggers, tick } = await selection(5);
  pages[0] = [pull(1), pull(2), pull(3)];
  reviews[2] = [[{ message: "unknown" }]];
  const batch = await tick();
  expect(batch.result).toBe("failed");
  expect(batch.items).toBeUndefined();
  expect(tasks.paused()).toHaveLength(0);
  delete reviews[2];
  current[1] = pull(4);
  current[2] = { ...pull(2), draft: true };
  await triggers.change(batch.id, "retry");
  const results = () => batch.items?.map((item) => item.result);
  await vi.waitFor(() => expect(results()).toEqual(["failed", "skipped", "accepted"]), { interval: 1 });
  expect(batch.items?.[0]?.error).toMatch(/Expected PR #1/);
  current[1] = { ...pull(1), state: "closed" };
  await triggers.change(batch.id, "retry");
  await vi.waitFor(() => expect(results()).toEqual(["skipped", "skipped", "accepted"]), { interval: 1 });
  expect(tasks.paused()).toHaveLength(1);
});
