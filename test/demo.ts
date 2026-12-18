import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { chromium } from "playwright"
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

async function record(t: TestContext, name: string, ...states: string[]) {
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
  async function shot(state: string) {
    await page.screenshot({ path: join(output, `${name}-${state}.png`), fullPage: true })
    await wait(1500)
  }
  return {
    page, shot, workspace, home, id,
    show: async () => JSON.parse((await cli("show", id)).stdout),
  }
}

test("a confirmed clear blocker resumes the waiting Run", async t => {
  const { page, shot, workspace, home, show } = await record(t, "blocker-cleared", "OPEN")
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
  const { page, shot, workspace, home, show } = await record(t, "blocker-unknown", "UNKNOWN")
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
