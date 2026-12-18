import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { chromium } from "playwright"
import { dev, fixture } from "./fixture.ts"

test("Task flow shows each Step's inputs, status and separate output", async t => {
  const { cli, configure, adopt } = fixture(t)
  const { workspace } = adopt()
  configure({ dev: { ...dev, items: [...dev.items,
    { kind: "step", name: "review", prompt: "/review {{.issue}}", model: "sonnet" },
  ] } })
  await cli("queue", "dev", "app#6", "--workspace", workspace)
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto((await cli("open", "--print")).stdout.trim())
  await page.getByText("review: pending").waitFor()
  writeFileSync(join(workspace, "finish"), "")
  await page.getByText("review: done").waitFor()
  const review = page.getByRole("listitem").filter({ hasText: "review: done" })
  await review.getByText("Inputs").click()
  for (const value of ["Fix example/app#6", "sonnet", "implement/HANDOFF.md", "implement/TRANSCRIPT.md"])
    await review.getByText(value).first().waitFor()
  await review.getByText("/review example/app#6", { exact: true }).waitFor()
  assert.equal(await review.getByText("Working now").count(), 0)
})
