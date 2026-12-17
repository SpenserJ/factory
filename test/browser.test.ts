import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { chromium } from "playwright"
import { fixture } from "./fixture.ts"

test("browser Start reports setup errors, then streams the Step through its Handoff", async t => {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  await cli("queue", "--paused", "dev", "app#3")
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto((await cli("open", "--print")).stdout.trim())
  const path = page.getByLabel("Workspace path")
  await path.fill(join(workspace, "missing"))
  await page.getByRole("button", { name: "Start" }).click()
  await page.getByRole("alert").filter({ hasText: /ENOENT/ }).waitFor()
  await page.reload()
  await page.getByRole("alert").filter({ hasText: /ENOENT/ }).waitFor()
  await path.fill(workspace)
  await page.getByRole("button", { name: "Start" }).click()
  await page.getByText("Working now").waitFor()
  await page.route("**/runs/*", route => route.abort())
  writeFileSync(join(workspace, "continue"), "")
  await page.getByText("Working now, still running").waitFor()
  writeFileSync(join(workspace, "finish"), "")
  await page.getByText(/No changes needed/).waitFor()
})

test("one-time open shows live queue and removal releases the key", async t => {
  const { cli } = fixture(t)
  const url = (await cli("open", "--print")).stdout.trim()
  const { origin } = new URL(url)
  assert.equal((await fetch(`${origin}/paused`)).status, 401)
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(url)
  await page.getByText("No paused Tasks").waitFor()
  assert.equal((await fetch(url)).status, 401)
  await cli("queue", "--paused", "dev", "app#2")
  await page.getByText("example/app#2").waitFor()
  await page.getByRole("button", { name: "Remove" }).click()
  await page.getByText("No paused Tasks").waitFor()
  await cli("queue", "--paused", "dev", "app#2")
})
