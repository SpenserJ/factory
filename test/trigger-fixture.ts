import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Activation } from "../shared/index.ts";
import { dev, fixture } from "./fixture.ts";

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
  const { read, request, cli, home, configure, suite, adopt, env } = fixture(t);
  suite();
  const { workspace } = adopt();
  const enable = (rules: object) => configure(pipelines, {}, undefined, rules);
  enable({ next: rule });
  const finish = (mode = "") => writeFileSync(join(workspace, "finish"), mode);
  const respond = (pages: object[][], reviews = {}, current = {}) =>
    writeFileSync(join(home, "responses"), JSON.stringify({ pages, reviews, current }));
  writeFileSync(
    join(home, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs")
const home = process.env.FACTORY_HOME
const args = process.argv.slice(2)
if (args[0] === "config") {
  if (fs.existsSync(home + "/interrupt")) {
    fs.writeFileSync(home + "/fetching", "")
    while (fs.existsSync(home + "/interrupt")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
  console.log("https"); process.exit()
}
fs.appendFileSync(home + "/reads", args.join(" ") + "\\n")
if (args[1] === "graphql") {
  const blockedBy = fs.existsSync(home + "/unknown") ? null : { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] }
  console.log("HTTP/2.0 200 OK\\r\\n\\r\\n" + JSON.stringify({ data: { repository: { issue: { blockedBy } } } }))
  return
}
const { pages, reviews, current } = JSON.parse(fs.readFileSync(home + "/responses"))
const path = args.at(-1).split("?")[0]
const [, , , , number, resource] = path.split("/")
if (path === "repos/example/app/issues" || path.startsWith("repos/example/app/issues/")) {
  const send = (data, status = 200) => console.log("HTTP/2.0 " + status + "\\r\\n\\r\\n" + JSON.stringify(data))
  if (!number) {
    if (!args.includes("--paginate")) process.exit(1)
    for (const page of pages) send(page)
    return
  }
  const file = home + "/assigned-" + number
  const item = { ...pages.flat().find(p => p.number == number), ...current[number] }
  if (fs.existsSync(file)) item.assignees = JSON.parse(fs.readFileSync(file))
  if (resource === "assignees") {
    if (!args.includes("assignees[]=me")) process.exit(1)
    const add = args.includes("POST")
    if (!add && !args.includes("DELETE")) process.exit(1)
    if (add && item.rejectStatus) {
      send({}, item.rejectStatus)
      console.error("gh: rejected (HTTP " + item.rejectStatus + ")")
      process.exitCode = 1
      return
    }
    if (item.throttled) {
      console.log("HTTP/2.0 429\\r\\nRetry-After: 300\\r\\n\\r\\n{}")
      process.exitCode = 1
      return
    }
    if (add && item.race) item.assignees.push({ login: "other" })
    item.assignees = add ? [...item.assignees, { login: "Me" }] : item.assignees.filter(u => u.login !== "Me")
    fs.writeFileSync(file, JSON.stringify(item.assignees))
    if (item.interrupt) setTimeout(() => process.exit(1), 30000)
    else if (add && item.offline) process.exit(1)
    else send(item, add ? 201 : 200)
  } else if (item.unavailable && fs.existsSync(file)) {
    send({}, 503)
    process.exitCode = 1
  } else send(item)
  return
}
if (args[0] !== "api" || args.includes("-X")) process.exit(1)
if (args.includes("--include") && fs.existsSync(home + "/failure")) {
  console.log(fs.readFileSync(home + "/failure", "utf8"))
  process.exit(1)
}
const response = resource === "reviews" ? reviews[number] : current[number]
if (response?.error) {
  console.error(response.error)
  process.exitCode = 1
  return
}
if (response?.status) {
  const status = response.status
  if (args.includes("--include")) console.log("HTTP/2.0 " + status + "\\r\\n" + (status === 503 ? "Retry-After: 300\\r\\n" : "") + "\\r\\n{}")
  console.error("gh: unavailable (HTTP " + status + ")")
  process.exitCode = 1
  return
}
const header = "HTTP/2.0 200 OK\\r\\n\\r\\n"
if (args.includes("--paginate")) {
  while (!number && fs.existsSync(home + "/hold-list")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  const data = number ? reviews[number] ?? [[]] : pages
  for (const page of Array.isArray(data) ? data : [data]) console.log(header + JSON.stringify(page))
  return
}
if (args.includes("--include")) process.stdout.write(header)
if (path === "user" && fs.existsSync(home + "/hold-scan")) setTimeout(() => process.exit(1), 30000)
else if (path === "user") console.log('{"login":"Me"}')
else if (!path.startsWith("repos/other/lib/pulls")) process.exit(1)
else console.log(JSON.stringify(current[number] ?? pages.flat().find(p => p.number == number)))
`,
  );
  async function get(...args: string[]) {
    if (args.length === 1 && (args[0] === "list" || args[0] === "triggers")) return read(args[0]);
    if (args.length === 2 && args[0] === "show") return read("show", args[1]!);
    if (args.length === 3 && args[0] === "triggers" && existsSync(join(home, "token")))
      return request("POST", `/triggers/${encodeURIComponent(args[2]!)}/${args[1]}`);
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
    writeFileSync(join(home, "new"), String(epoch + seconds * 1000));
    renameSync(join(home, "new"), join(home, "now"));
    Object.assign(env, { NODE_OPTIONS: `--import=${new URL("clock.mjs", import.meta.url)}` });
  };
  return { get, cli, home, enable, finish, respond, activations, start, done, until, configure, read, time };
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
