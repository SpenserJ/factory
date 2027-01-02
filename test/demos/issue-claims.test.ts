import { waitFor } from "../wait-for.ts";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { setTimeout as wait } from "node:timers/promises";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

function candidate(number: number) {
  return {
    number,
    repository_url: "https://api.github.com/repos/example/app",
    state: "open",
    created_at: new Date(Date.UTC(2026, 0, number)).toISOString(),
    labels: [{ name: "ready-for-agent" }],
    assignees: [],
    issue_dependencies_summary: { blocked_by: 0 },
    sub_issues_summary: { total: 0 },
  };
}

function github(home: string, initial: object[]) {
  const issuesPath = join(home, "issues.json");
  const assignmentsPath = join(home, "assignments.json");
  const setIssues = (issues: object[]) => writeFileSync(issuesPath, JSON.stringify(issues));
  setIssues(initial);
  writeFileSync(assignmentsPath, "{}");
  writeFileSync(
    join(home, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs")
const home = process.env.FACTORY_HOME
const args = process.argv.slice(2)
if (args[0] === "config") { console.log("https"); process.exit() }
if (args[0] !== "api") process.exit(1)
const path = args.at(-1)
const send = (data, status = 200) => console.log("HTTP/2.0 " + status + "\\r\\n\\r\\n" + JSON.stringify(data))
if (path === "user") { send({ login: "Me" }); process.exit() }
if (path.startsWith("repos/example/app/issues?")) {
  send(JSON.parse(fs.readFileSync(home + "/issues.json")))
  process.exit()
}
const match = /^repos\\/example\\/app\\/issues\\/(\\d+)(?:\\/(assignees))?$/.exec(path)
if (match) {
  const [, number, resource] = match
  const issues = JSON.parse(fs.readFileSync(home + "/issues.json"))
  const issue = issues.find(item => item.number === Number(number))
  const assignmentsPath = home + "/assignments.json"
  const assignments = JSON.parse(fs.readFileSync(assignmentsPath))
  const current = { ...issue, assignees: assignments[number] ?? issue.assignees }
  if (resource === "assignees" && args.includes("POST")) {
    assignments[number] = [{ login: "Me" }]
    fs.writeFileSync(assignmentsPath, JSON.stringify(assignments))
    current.assignees = assignments[number]
    send(current, 201)
  } else send(current)
  process.exit()
}
if (path.startsWith("repos/")) {
  const [, owner, repo, , number] = path.split("/")
  send({ number: Number(number), base: { repo: { full_name: owner + "/" + repo } }, head: { repo: { full_name: owner + "/" + repo } } })
  process.exit()
}
process.exit(1)
`,
    { mode: 0o700 },
  );
  chmodSync(join(home, "gh"), 0o700);
  return setIssues;
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  const deadline = performance.now() + 15000;
  let value: T;
  do {
    value = await read();
    if (ready(value)) return value;
    await wait(40);
  } while (performance.now() < deadline);
  throw Error(`Timed out waiting for demo state: ${JSON.stringify(value)}`);
}

async function sourceTask(t: Parameters<typeof fixture>[0], name: string, initialIssues: object[]) {
  const { home, cli, configure, adopt, read, suite } = fixture(t);
  suite();
  const { workspace } = adopt();
  configure({ dev }, {}, undefined, {
    nextIssue: {
      source: { pipeline: "dev", repo: "example/app" },
      repo: "example/app",
      selection: "wait-for-one",
      intervalSeconds: 1,
      target: { pipeline: "dev", issue: "issue" },
    },
  });
  const setIssues = github(home, initialIssues);
  const { id } = JSON.parse((await cli("queue", "dev", "app#42", "--workspace", workspace)).stdout);
  const { page, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Run 1: running").waitFor();
  writeFileSync(join(workspace, "finish"), "");
  await page.getByText("Run 1: done").waitFor();
  return { id, page, shot, setIssues, read };
}

test("a successful Run claims an eligible issue and queues its dev Task", async (t) => {
  const demo = await sourceTask(t, "issue-claim", [candidate(43)]);
  const { page, shot, read } = demo;
  const [activation] = await until(
    async () => (await read("triggers")).activations,
    (list) => list[0]?.result === "accepted",
  );
  assert.equal(activation.result, "accepted");
  await page.getByText("dev · example/app#43", { exact: true }).waitFor();
  const [settledActivation] = (await read("triggers")).activations;
  assert.equal(settledActivation.result, "accepted");
  assert.equal(settledActivation.items[0].claim.state, "verified");
  assert.equal(
    (await read("list")).some((task: { params: { issue: string } }) => task.params.issue === "example/app#43"),
    true,
  );
  await page.reload();
  await page.getByText("dev · example/app#43", { exact: true }).waitFor();
  await shot("queued");
});

test("wait-for-one claims an issue after it becomes eligible", async (t) => {
  const demo = await sourceTask(t, "issue-wait", []);
  const { page, shot, setIssues, read } = demo;
  await waitFor(async () => {
    const [activation] = (await read("triggers")).activations;
    assert.equal(activation?.poll?.result, "empty");
  });
  assert.equal((await read("list")).length, 1);
  await shot("waiting");
  setIssues([candidate(43)]);
  await until(
    async () => (await read("triggers")).activations,
    (list) => list[0]?.result === "accepted",
  );
  await page.reload();
  await page.getByText("dev · example/app#43", { exact: true }).waitFor();
  await shot("queued");
});
