import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixture } from "../fixture.ts";
import { record } from "./record.ts";

async function chart(t: TestContext, name: string) {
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
      pipelines: {},
      workspacesRoot: join(home, "factory workspaces"),
    }),
  );
  writeFileSync(join(workspace, "draft"), JSON.stringify({ items }));
  writeFileSync(join(workspace, "finish"), "");
  writeFileSync(
    join(workspace, "report"),
    JSON.stringify({
      status: "done",
      produced: [],
      missing: [],
      posted: [
        { id: "map", url: issue(100) },
        { id: "child-1", url: issue(101) },
      ],
    }),
  );
  const { id } = JSON.parse(
    (await cli("queue", "chart", "example/app", "Reliability roadmap", "--workspace", workspace)).stdout,
  );
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Why: Keep the plan in one place", { exact: true }).waitFor();
  return { page, click, shot, id, show: () => read("show", id), list: () => read("list") };
}

test("chart approval publishes the map and queues selected tickets paused", async (t) => {
  const { page, click, shot, list } = await chart(t, "wayfinder-chart");
  await page.getByRole("button", { name: "Approve (3)" }).waitFor();
  await shot("draft");
  await click(page.getByLabel("Include").last());
  await page.getByRole("button", { name: "Approve (2)" }).waitFor();
  await shot("selected");
  await click(page.getByRole("button", { name: "Approve (2)" }));
  await page.getByText("ticket · example/app#100 / example/app#101", { exact: true }).waitFor();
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
