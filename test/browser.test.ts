import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "playwright"
import { fixture } from "./fixture.ts"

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
