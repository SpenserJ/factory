import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { chromium, type Locator } from "playwright"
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
  await page.addInitScript(() => {
    const cursor = document.createElement("div")
    cursor.id = "demo-cursor"
    cursor.setAttribute("aria-hidden", "true")
    Object.assign(cursor.style, {
      position: "fixed", pointerEvents: "none", zIndex: "2147483647",
      left: "-18px", top: "-18px", width: "36px", height: "36px",
      borderRadius: "50%", background: "rgba(245, 158, 11, 0.3)",
      boxShadow: "inset 0 0 0 2px #b45309", opacity: "0",
      transform: `translate(${innerWidth / 2}px, ${innerHeight / 2}px)`,
      transition: "transform 650ms ease-in-out, opacity 150ms",
    })
    const arrow = document.createElement("div")
    Object.assign(arrow.style, {
      position: "absolute", left: "18px", top: "18px", width: "16px", height: "22px",
      background: "#111827", clipPath: "polygon(0 0, 100% 63%, 58% 63%, 82% 92%, 61% 100%, 37% 70%, 0 95%)",
    })
    cursor.append(arrow)
    addEventListener("DOMContentLoaded", () => document.body.append(cursor))
    addEventListener("mousemove", event => {
      cursor.style.transform = `translate(${event.clientX}px, ${event.clientY}px)`
      cursor.style.opacity = "1"
    })
    addEventListener("mousedown", () => {
      cursor.style.background = "rgba(245, 158, 11, 0.65)"
      cursor.style.boxShadow = "inset 0 0 0 3px #92400e, 0 0 0 8px rgba(245, 158, 11, 0.3)"
    })
    addEventListener("mouseup", () => {
      cursor.style.opacity = "0"
      cursor.style.background = "rgba(245, 158, 11, 0.3)"
      cursor.style.boxShadow = "inset 0 0 0 2px #b45309"
    })
  })
  await page.goto((await cli("open", "--print")).stdout.trim())
  await page.getByText("example/app#42").waitFor()
  async function click(target: Locator, position?: { x: number, y: number }) {
    await target.hover({ position })
    await wait(1000)
    await target.click({ position, delay: 450 })
    await wait(200) // Let the cursor fade before capturing the result.
  }
  async function shot(state: string) {
    await page.screenshot({ path: join(output, `${name}-${state}.png`), fullPage: true })
    await wait(1500) // Hold the state long enough to read in the recording.
  }
  return { page, click, shot, workspace, show: async () => JSON.parse((await cli("show", id)).stdout) }
}

test("stopping the development preview leaves the other Session running", async t => {
  const dev = preview(t)
  const login = (await dev.cli("open", "--print")).stdout.trim()
  const { page, click, shot, show } = await record(t, "isolation")
  const dashboard = page.url()
  assert.notEqual(new URL(login).origin, new URL(dashboard).origin)
  await click(page.getByRole("button", { name: "Start" }))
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
  await click(page.getByText("Inputs"), { x: 25, y: 10 })
  await shot("preserved")
})

test("stop and retry a simulated Step", async t => {
  const { page, click, shot, workspace } = await record(t, "retry")
  await click(page.getByRole("button", { name: "Start" }))
  await page.getByText("Working now").waitFor()
  await wait(1500)
  await click(page.getByRole("button", { name: "Stop Step" }))
  await page.getByRole("alert").filter({ hasText: /stopped/i }).waitFor()
  await shot("stopped")
  writeFileSync(join(workspace, "finish"), "")
  await click(page.getByRole("button", { name: "Retry" }))
  await page.getByText("implement: done").waitFor()
  await shot("done")
})
