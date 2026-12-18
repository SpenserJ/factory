import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { chromium } from "playwright"
import { fixture, preview } from "./fixture.ts"

mkdirSync("pr-media", { recursive: true })
const output = mkdtempSync("pr-media/demo-")
console.log(`Recording to ${output}`)

async function record(t: TestContext, name: string) {
  const { cli, adopt } = fixture(t)
  const { workspace } = adopt()
  const { id } = JSON.parse((await cli("queue", "--paused", "dev", "app#42", "--workspace", workspace)).stdout)
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  const size = { width: 1280, height: 800 }
  const recording = browser.newPage({ viewport: size, recordVideo: { dir: output, size } })
  t.after(async () => {
    try {
      const page = await recording
      await page.close()
      renameSync(await page.video()!.path(), join(output, `${name}.webm`))
    } finally {
      await browser.close()
    }
  })
  const page = await recording
  page.setDefaultTimeout(8000)
  await page.goto((await cli("open", "--print")).stdout.trim())
  await page.getByText("example/app#42").waitFor()
  async function shot(state: string) {
    await page.screenshot({ path: join(output, `${name}-${state}.png`), fullPage: true })
    await wait(1500) // Hold the state long enough to read in the recording.
  }
  return { page, shot, workspace, show: async () => JSON.parse((await cli("show", id)).stdout) }
}

test("stopping the development preview leaves the other Session running", async t => {
  const dev = preview(t)
  const login = (await dev.cli("open", "--print")).stdout.trim()
  const { page, shot, show } = await record(t, "isolation")
  const dashboard = page.url()
  assert.notEqual(new URL(login).origin, new URL(dashboard).origin)
  await page.getByRole("button", { name: "Start" }).click()
  await page.getByText("Working now").waitFor()
  const before = await show()
  assert.ok(before.sessionId)
  await shot("running")
  await page.goto(login)
  await page.getByText("Software Factory / dev").waitFor()
  await page.getByText("example/app#1").waitFor()
  await shot("preview")
  await dev.cli("stop")
  await page.goto(dashboard)
  await page.getByText("Software Factory / test").waitFor()
  await page.getByText("Working now").waitFor()
  const after = await show()
  assert.equal(after.status, "running")
  assert.equal(after.sessionId, before.sessionId)
  await page.getByText("Inputs").click()
  await shot("preserved")
})

test("stop and retry a simulated Step", async t => {
  const { page, shot, workspace } = await record(t, "retry")
  await page.getByRole("button", { name: "Start" }).click()
  await page.getByText("Working now").waitFor()
  await wait(1500)
  await page.getByRole("button", { name: "Stop Step" }).click()
  await page.getByRole("alert").filter({ hasText: /stopped/i }).waitFor()
  await shot("stopped")
  writeFileSync(join(workspace, "finish"), "")
  await page.getByRole("button", { name: "Retry" }).click()
  await page.getByText("implement: done").waitFor()
  await shot("done")
})
