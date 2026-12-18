import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { chromium, type Locator, type Page } from "playwright"
import { dev, fixture } from "./fixture.ts"

mkdirSync("pr-media", { recursive: true })
const output = mkdtempSync("pr-media/demo-")
console.log(`Recording to ${output}`)

function response(home: string, ...states: string[]) {
  const blockedBy = { totalCount: states.length, pageInfo: { hasNextPage: false },
    nodes: states.map((state, i) => ({ state, id: String(i) })) }
  writeFileSync(join(home, "response"), "HTTP/2.0 200 OK\r\n\r\n" +
    JSON.stringify({ data: { repository: { issue: { blockedBy } } } }))
}

async function redactPaths(page: Page) {
  await page.evaluate(() => {
    function scrub(node: Node) {
      if (node instanceof Text) {
        const cleaned = node.data.replace(/\/(?:private\/)?var\/folders\/[^\s]+/g, "example/demo-workspace")
        if (cleaned !== node.data) node.data = cleaned
      }
      if (node instanceof HTMLInputElement && node.name === "workspace")
        node.value = "example/demo-workspace"
      for (const child of node.childNodes) scrub(child)
    }
    new MutationObserver(records => records.forEach(record => {
      if (record.type === "childList") record.addedNodes.forEach(scrub)
      else scrub(record.target)
    })).observe(document.body, { childList: true, characterData: true, subtree: true })
    scrub(document.body)
  })
}

async function recordBlocker(t: TestContext, name: string, ...states: string[]) {
  const instance = fixture(t)
  const { home, cli, configure, adopt } = instance
  const { workspace } = adopt()
  configure({ dev: { ...dev, items: [
    { kind: "wait", condition: "issue-unblocked", intervalSeconds: 1 }, ...dev.items,
  ] } })
  writeFileSync(join(home, "gh"), "#!/bin/sh\ncat \"$FACTORY_HOME/response\"\n")
  chmodSync(join(home, "gh"), 0o700)
  response(home, ...states)
  const { id } = JSON.parse((await cli("queue", "dev", "app#42", "--workspace", workspace)).stdout)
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
  page.setDefaultTimeout(15000)
  await page.goto((await cli("open", "--print")).stdout.trim())
  await page.evaluate(() => {
    const redact = () => document.querySelectorAll("article > section > div:first-child").forEach(element => {
      if (element.textContent !== "Workspace: example/app at synthetic revision")
        element.textContent = "Workspace: example/app at synthetic revision"
    })
    new MutationObserver(redact).observe(document.body, { childList: true, subtree: true })
    redact()
  })
  await page.getByText("example/app#42:").waitFor()
  await redactPaths(page)
  async function shot(state: string) {
    await redactPaths(page)
    await page.screenshot({ path: join(output, `${name}-${state}.png`), fullPage: true })
    await wait(1500)
  }
  return {
    page, shot, workspace, home, id,
    show: async () => JSON.parse((await cli("show", id)).stdout),
  }
}

async function record(t: TestContext, name: string,
  setup?: (tools: ReturnType<typeof fixture>, workspace: string) => Promise<void>, init?: () => void) {
  const tools = fixture(t)
  const { cli, adopt } = tools
  const { workspace } = adopt()
  if (setup) await setup(tools, workspace)
  else await cli("queue", "--paused", "dev", "app#42", "--workspace", workspace)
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
  if (init) await page.addInitScript(init)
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
  await page.getByRole("heading", { name: "Needs you" }).waitFor()
  await redactPaths(page)
  async function click(target: Locator, position?: { x: number, y: number }) {
    await target.hover({ position })
    await wait(1000)
    await target.click({ position, delay: 450 })
    await redactPaths(page)
    await wait(200)
  }
  async function shot(state: string) {
    await redactPaths(page)
    await page.screenshot({ path: join(output, `${name}-${state}.png`), fullPage: true })
    await wait(1500)
  }
  return { page, click, shot, workspace, cli, adopt }
}

test("a confirmed clear blocker resumes the waiting Run", async t => {
  const { page, shot, workspace, home, show } = await recordBlocker(t, "blocker-cleared", "OPEN")
  await page.getByText("example/app#42: blocked.", { exact: false }).waitFor()
  const blocked = await show()
  assert.equal(blocked.status, "wait")
  assert.equal(blocked.sessionId, "")
  await shot("blocked")

  writeFileSync(join(workspace, "finish"), "")
  response(home, "CLOSED")
  await page.getByText("implement: done").waitFor()
  assert.equal((await show()).status, "done")
  await shot("resumed")
})

test("an unknown blocker state stays held until GitHub confirms closure", async t => {
  const { page, shot, workspace, home, show } = await recordBlocker(t, "blocker-unknown", "UNKNOWN")
  await page.getByText("example/app#42: unknown.", { exact: false }).waitFor()
  const unknown = await show()
  assert.equal(unknown.status, "wait")
  assert.equal(unknown.sessionId, "")
  await shot("unknown")

  writeFileSync(join(workspace, "finish"), "")
  response(home)
  await page.getByText("implement: done").waitFor()
  assert.equal((await show()).status, "done")
  await shot("confirmed-clear")
})

test("triage mixed Tasks by Pipeline and inspect a Step Handoff", async t => {
  const { page, click, shot } = await record(t, "triage", async (tools, firstWorkspace) => {
    const review = {
      ...dev, items: [{ kind: "step", name: "prepare", prompt: "/prepare" }, ...dev.items],
    }
    tools.configure({ dev, planning: dev, "cheap-test": dev, review })
    for (const [index, [pipeline, mode]] of [
      ["dev", "failed"], ["planning", "blocked"], ["cheap-test", ""], ["dev"], ["review", "native"],
    ].entries()) {
      const { workspace } = index === 0 ? { workspace: firstWorkspace } : tools.adopt()
      if (pipeline === "review") {
        writeFileSync(join(workspace, "diff"), "")
        writeFileSync(join(workspace, "finish"), "")
        writeFileSync(join(workspace, "ask-implement"), "")
      } else if (mode !== undefined) writeFileSync(join(workspace, "finish"), mode)
      await tools.cli("queue", pipeline!, `app#${index + 1}`, "--workspace", workspace)
    }
    const { workspace } = tools.adopt()
    await tools.cli("queue", "--paused", "dev", "app#6", "--workspace", workspace)
  })
  await page.clock.setFixedTime(new Date(Date.now() + 12 * 60000))
  await page.reload()
  const button = (name: RegExp) => page.getByRole("button", { name })
  await button(/^All · 3.*oldest 12m/).waitFor()
  await button(/^Cheap-test · 0/).waitFor()
  await page.getByRole("heading", { name: "Running · 1" }).waitFor()
  await page.getByRole("heading", { name: "Waiting · 1" }).waitFor()
  await page.getByRole("heading", { name: "Done · 1" }).waitFor()
  await shot("queue")
  await click(button(/^Dev · 1/))
  await button(/^Retry$/).waitFor()
  await click(button(/^Context$/))
  await page.getByText("Retry starts a fresh Session.").waitFor()
  await shot("quick-retry")
  await click(button(/^Review · 1/))
  await click(page.getByRole("link", { name: "prepare" }))
  const step = page.getByRole("listitem").filter({ hasText: "prepare: done" })
  await step.getByText("Handoff", { exact: true }).waitFor()
  await click(step.getByText("Diff (2)"))
  await step.getByText("-old +new", { exact: true }).waitFor()
  await shot("handoff-diff")
})

test("a live Question notification returns to All", async t => {
  const { page, click, shot, cli, adopt } = await record(t, "alerts", async (tools, workspace) => {
    tools.configure({ dev, planning: dev })
    await tools.cli("queue", "--paused", "planning", "app#1", "--workspace", workspace)
  }, () => {
    class DemoNotification {
      static permission = "granted"
      onclick: (() => void) | null = null
      private readonly button: HTMLButtonElement
      constructor(title: string) {
        this.button = document.createElement("button")
        this.button.textContent = title
        Object.assign(this.button.style, {
          position: "fixed", right: "24px", top: "24px", zIndex: "2147483647",
          padding: "16px 24px", borderRadius: "12px", background: "#111827", color: "white",
          boxShadow: "0 8px 24px #0006",
        })
        this.button.onclick = () => this.onclick?.()
        document.body.append(this.button)
      }
      close() { this.button.remove() }
    }
    Object.assign(window, { Notification: DemoNotification })
  })
  const button = (name: RegExp) => page.getByRole("button", { name })
  await button(/^Planning · 0/).waitFor()
  await click(button(/^Planning · 0/))
  await page.getByText("Alerts on").waitFor()
  await shot("alerts-ready")
  await wait(1000)
  const { workspace } = adopt()
  writeFileSync(join(workspace, "finish"), "native")
  await cli("queue", "dev", "app#2", "--workspace", workspace)
  await button(/^All · 1/).waitFor()
  await page.getByRole("button", { name: "Question: 3" }).waitFor()
  await shot("question-alert")
  await click(page.getByRole("button", { name: "Question: 3" }))
  await button(/^All · 1/).waitFor()
  await page.getByText("Plan release").waitFor()
  await shot("all-questions")
})
