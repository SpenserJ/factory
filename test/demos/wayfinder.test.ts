import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

async function chart(t: TestContext, name: string, split = false) {
  const { read, home, cli, adopt } = fixture(t);
  const { workspace } = adopt();
  const issue = (number: number) => `https://github.com/example/app/issues/${number}`;
  const items = [
    {
      id: "map",
      target: { kind: "github-issue", locator: "example/app" },
      content: "Reliability roadmap\nA map of the work",
      why: "Keep the plan in one place",
    },
    {
      id: "child-1",
      target: { kind: "github-issue", locator: "example/app" },
      content: "Add service health checks",
      why: "Detect failures early",
    },
    {
      id: "child-2",
      target: { kind: "github-issue", locator: "example/app" },
      content: "Document incident response",
      why: "Make recovery repeatable",
    },
  ];
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      defaultOwner: "example",
      pipelines: split
        ? { dev: { ...dev, items: [{ kind: "wait", condition: "issue-unblocked" }, ...dev.items] } }
        : {},
      workspacesRoot: join(home, "factory workspaces"),
    }),
  );
  writeFileSync(join(workspace, "draft"), JSON.stringify({ items: split ? items.slice(0, 1) : items }));
  writeFileSync(join(workspace, "finish"), "");
  writeFileSync(
    join(workspace, "report"),
    JSON.stringify({
      status: "done",
      produced: [],
      missing: [],
      posted: [{ id: "map", url: issue(100) }, ...(split ? [] : [{ id: "child-1", url: issue(101) }])],
    }),
  );
  const { id } = JSON.parse(
    (await cli("queue", "chart", "example/app", "Reliability roadmap", "--workspace", workspace)).stdout,
  );
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Why: Keep the plan in one place", { exact: true }).waitFor();
  if (split) {
    const edge = { id: "I101", state: "OPEN", repository: { nameWithOwner: "example/app" }, number: 101 };
    const connection = (nodes: object[]) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } });
    const result = (nodes: object[]) =>
      JSON.stringify({
        data: {
          repository: {
            issue: {
              parent: null,
              subIssues: connection([]),
              blockedBy: connection(nodes),
            },
          },
        },
      });
    writeFileSync(
      join(home, "gh"),
      `#!/bin/sh
printf 'HTTP/2 200 OK\\n\\n'
case "$*" in
  *number=102*) echo '${result([edge])}' ;;
  *) echo '${result([])}' ;;
esac
`,
    );
    const slices = items.slice(1).map(({ target, content, why }, i) => ({
      id: i ? "guide" : "health",
      target: { ...target, labels: ["ready-for-agent"] },
      title: content,
      content: `${i ? "Describe how to respond to failed checks." : "Report service health at /health."}\nMap: ${issue(100)}`,
      why,
      blockedBy: i ? ["health"] : [],
    }));
    writeFileSync(join(workspace, "draft"), JSON.stringify({ items: slices }));
    await click(page.getByRole("button", { name: "Approve (1)" }));
    await page.getByText("Blocked by: health").waitFor();
    const posted = slices.map(({ id }, i) => ({ id, url: issue(101 + i) }));
    writeFileSync(join(workspace, "report"), JSON.stringify({ status: "done", produced: [], posted, missing: [] }));
  }
  return { page, click, shot, id, show: () => read("show", id), list: () => read("list") };
}

test("approve ordered implementation issues and queue both paused", async (t) => {
  const { page, click, shot, list } = await chart(t, "wayfinder-split", true);
  await shot("dependencies");
  await click(page.getByLabel("Include").last());
  assert.ok(await page.getByRole("button", { name: "Approve (1)" }).isDisabled());
  await shot("revision-required");
  await click(page.getByLabel("Include").last());
  await click(page.getByRole("button", { name: "Approve (2)" }));
  for (const n of [101, 102]) await page.getByText(`dev · example/app#${n}`, { exact: true }).waitFor();
  const tasks = (await list()).filter((task: { pipeline: string }) => task.pipeline === "dev");
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((task: { workspace?: string }) => !task.workspace));
  await shot("paused");
});

test("skip the complete split without queueing implementation issues", async (t) => {
  const { page, click, shot, list } = await chart(t, "wayfinder-split-skip", true);
  await shot("review");
  for (const box of await page.getByLabel("Include").all()) await click(box);
  const skip = page.getByRole("button", { name: "Skip posting" });
  await skip.waitFor();
  await shot("skip");
  await click(skip);
  await page.getByText("Run 1: done").waitFor();
  assert.equal((await list()).length, 1);
  await shot("done");
});

test("chart approval publishes the map and queues selected tickets paused", async (t) => {
  const { page, click, shot, list } = await chart(t, "wayfinder-chart");
  await page.getByRole("button", { name: "Approve (3)" }).waitFor();
  await shot("draft");
  await click(page.getByLabel("Include").last());
  await page.getByRole("button", { name: "Approve (2)" }).waitFor();
  await shot("selected");
  await click(page.getByRole("button", { name: "Approve (2)" }));
  await page.getByText("ticket · map: example/app#100 / ticket: example/app#101", { exact: true }).waitFor();
  const requests = await list();
  assert.deepEqual(
    requests
      .filter((request: { pipeline: string }) => request.pipeline === "ticket")
      .map((request: { params: { ticket: string } }) => request.params.ticket),
    ["example/app#101"],
  );
  await shot("queued");
});

test("skipping a chart batch ends without publishing or queuing tickets", async (t) => {
  const { page, click, shot, show, list } = await chart(t, "wayfinder-skip");
  for (const checkbox of await page.getByLabel("Include").all()) await click(checkbox);
  await page.getByRole("button", { name: "Skip posting" }).waitFor();
  await shot("review");
  await click(page.getByRole("button", { name: "Skip posting" }));
  await page.getByText("Run 1: done").waitFor();
  const run = await show();
  assert.equal(run.steps.at(-1)?.sessionId, undefined);
  assert.match(run.handoff, /Human chose Skip posting/);
  assert.deepEqual(
    (await list()).filter((request: { pipeline: string }) => request.pipeline === "ticket"),
    [],
  );
  await shot("skipped");
});
