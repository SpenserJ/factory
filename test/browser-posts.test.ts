import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { chromium } from "playwright"
import { fixture } from "./fixture.ts"

test("an implicit Gate previews a batch and sends only selected posts and edits", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  const items = ["one", "two"].map(id => ({
    id, target: { kind: "jira-comment", locator: "APP-12" }, content: `Post ${id}`, why: `Reason ${id}`,
  }))
  writeFileSync(join(workspace, "draft"), JSON.stringify({ items }))
  const url = "https://example.atlassian.net/browse/APP-12?focusedCommentId=12"
  writeFileSync(join(workspace, "report"), JSON.stringify({
    status: "done", produced: [url], posted: [{ id: "two", url }], missing: [],
  }))
  writeFileSync(join(workspace, "finish"), "")
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout)
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto((await cli("open", "--print")).stdout.trim())
  await page.getByText("Why: Reason one", { exact: true }).waitFor()
  await page.getByLabel("Include").first().uncheck()
  await page.getByLabel("Include").last().uncheck()
  await page.getByRole("button", { name: "Skip posting" }).waitFor()
  await page.getByLabel("Include").last().check()
  await page.getByLabel("Notes or edits").last().fill("Mention rollout")
  await page.getByRole("button", { name: "Approve with edits (1)" }).click()
  await page.getByRole("link", { name: url }).waitFor()
  const run = JSON.parse((await cli("show", id)).stdout)
  assert.doesNotMatch(run.inputs.prompt, /Post one/)
  assert.match(run.inputs.prompt, /Mention rollout/)
})
