import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixture } from "../fixture.ts";
import { record } from "./record.ts";

async function draft(t: TestContext, name: string) {
  const { read, cli, adopt } = fixture(t);
  const { workspace } = adopt();
  const items = ["one", "two"].map((id) => ({
    id,
    target: { kind: "jira-comment", locator: "APP-12" },
    content: `Post ${id}`,
    why: `Reason ${id}`,
  }));
  writeFileSync(join(workspace, "draft"), JSON.stringify({ items }));
  const url = "https://example.atlassian.net/browse/APP-12?focusedCommentId=12";
  writeFileSync(
    join(workspace, "report"),
    JSON.stringify({
      status: "done",
      produced: [url],
      posted: [{ id: "two", url }],
      missing: [],
    }),
  );
  writeFileSync(join(workspace, "finish"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Why: Reason one", { exact: true }).waitFor();
  await shot("preview");
  await click(page.getByLabel("Include").first());
  await click(page.getByLabel("Include").last());
  await page.getByRole("button", { name: "Skip posting" }).waitFor();
  return { page, click, shot, url, show: () => read("show", id) };
}

test("an implicit Gate requires revision or clearing notes and sends only selected posts", async (t) => {
  const { page, click, shot, url, show } = await draft(t, "approve-edits");
  await click(page.getByLabel("Include").last());
  await page.getByLabel("Notes or edits").last().fill("Mention rollout");
  const approve = page.getByRole("button", { name: "Approve (1)" });
  assert.ok(await approve.isDisabled());
  await shot("edited");
  await page.getByLabel("Notes or edits").last().clear();
  await click(approve);
  await click(page.getByText("Run 1: done"));
  await page.getByRole("paragraph").filter({ hasText: "two:" }).getByRole("link", { name: url }).waitFor();
  const run = await show();
  assert.doesNotMatch(run.inputs.prompt, /Post one/);
  assert.doesNotMatch(run.inputs.prompt, /Mention rollout/);
  await shot("posted");
});

test("deselecting every item skips posting without a new Session", async (t) => {
  const { page, click, shot, show } = await draft(t, "skip-posting");
  await shot("excluded");
  await click(page.getByRole("button", { name: "Skip posting" }));
  await page.getByText("Run 1: done").waitFor();
  const post = (await show()).steps.at(-1);
  assert.ok(!post.sessionId);
  assert.match(post.handoff, /Human chose Skip posting/);
  assert.deepEqual(post.batch.posted, []);
  await shot("skipped");
});
