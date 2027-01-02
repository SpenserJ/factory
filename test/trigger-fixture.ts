import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "vitest";
import { setTimeout as wait } from "node:timers/promises";
import type { Activation } from "../shared/index.ts";
import { dev, fixture } from "./fixture.ts";
import { defined } from "../shared/defined.ts";

export const review = {
  ...dev,
  key: ["change"],
  brief: "{{.scope}} {{.change}} {{.style}}",
  params: { scope: { type: "string" }, change: { type: "pr" }, style: { type: "string", default: "brief" } },
};

export const rule = {
  source: { pipeline: "dev", repo: "Example/App", inputs: { note: "ready" } },
  repo: "other/lib",
  target: { pipeline: "review", pr: "change", inputs: { scope: "full" } },
};

export const pipelines = { dev, review: { ...review, repos: ["example/app", "{{.change}}"] } };

export const pull = (number: number) => ({
  base: { repo: { full_name: "Other/Lib" } },
  number,
  created_at: `2026-01-${String(number).padStart(2, "0")}T00:00:00Z`,
  state: "open",
  draft: false,
  user: { login: "author" },
  head: { repo: { full_name: "other/lib" } },
});

export function setup(t: TestContext) {
  const { read, request, cli, home, configure, suite, adopt, setTime, env, expectDaemonDiagnostic } = fixture(t);
  suite();
  const { workspace } = adopt();
  const enable = (rules: object) => configure(pipelines, {}, undefined, rules);
  enable({ next: rule });
  const finish = (mode = "") => writeFileSync(join(workspace, "finish"), mode);
  const respond = (pages: object[][], reviews = {}, current = {}) =>
    writeFileSync(join(home, "responses"), JSON.stringify({ pages, reviews, current }));
  Object.assign(env, { FACTORY_TEST_TRIGGERS: "1" });
  async function get(...args: string[]) {
    if (args.length === 1 && (args[0] === "list" || args[0] === "triggers")) return read(args[0]);
    if (args.length === 2 && args[0] === "show") return read("show", defined(args[1]));
    if (args.length === 3 && args[0] === "triggers" && existsSync(join(home, "token")))
      return request("POST", `/triggers/${encodeURIComponent(defined(args[2]))}/${args[1]}`);
    return JSON.parse((await cli(...args)).stdout);
  }
  async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const value = await read();
      if (ready(value)) return value;
      await wait(40);
    }
    assert.fail("Timed out waiting for daemon");
  }
  const activations = (count: number) =>
    until(
      async (): Promise<Activation[]> => (await read("triggers")).activations,
      (list) => list.length === count && list.every((a) => a.result !== "pending"),
    );
  const start = (issue = "app#1", note = "ready") => get("queue", "dev", issue, note, "--workspace", workspace);
  const done = (id: string) =>
    until(
      () => read("show", id),
      (run) => run.status === "done",
    );
  const time = (seconds: number) => {
    setTime(epoch + seconds * 1000);
  };
  return {
    get,
    cli,
    home,
    enable,
    finish,
    respond,
    activations,
    start,
    done,
    until,
    configure,
    read,
    time,
    expectDaemonDiagnostic,
  };
}

export const waiting = { ...rule, selection: "wait-for-one" };

export const epoch = 1800000000000;

export const implementation = {
  source: rule.source,
  repo: "Example/App",
  target: { pipeline: "dev", issue: "issue" },
};

export const leaf = (number: number) => ({
  number,
  repository_url: "https://api.github.com/repos/Example/App",
  state: "open",
  created_at: new Date(epoch + number * 1000).toISOString(),
  labels: [{ name: "ready-for-agent" }],
  assignees: [],
  issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 1 },
  sub_issues_summary: { total: 0 },
});

export function searches(t: TestContext) {
  const context = setup(t);
  const { home, time, enable, read, until, respond, finish } = context;
  const file = (name: string) => join(home, name);
  time(0);
  enable({ next: waiting });
  respond([[]]);
  finish();
  const inspect = (ready: (list: Activation[]) => boolean) =>
    until(async (): Promise<Activation[]> => (await read("triggers")).activations, ready);
  const scans = () => readFileSync(file("reads"), "utf8").match(/pulls\?/g)?.length ?? 0;
  return { ...context, file, time, inspect, scans };
}
