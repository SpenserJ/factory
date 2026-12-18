import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { chromium } from "playwright"
import { dev, fixture } from "./fixture.ts"

test("mixed Pipelines keep drafts, link earlier Handoffs and show recorded Step diffs", async t => {
  const { cli, configure, adopt } = fixture(t)
  configure({ dev, planning: dev, "cheap-test": dev, review: {
    ...dev, items: [{ kind: "step", name: "prepare", prompt: "/prepare" }, ...dev.items],
  } })
  for (const [index, [pipeline, mode]] of [
    ["dev", "failed"], ["planning", "blocked"], ["cheap-test", ""], ["dev"], ["review", "native"],
  ].entries()) {
    const { workspace } = adopt()
    if (pipeline === "review") {
      writeFileSync(join(workspace, "diff"), "")
      // Only the second Step asks the Question.
      writeFileSync(join(workspace, "finish"), "")
      writeFileSync(join(workspace, "ask-implement"), "")
    } else if (mode !== undefined) writeFileSync(join(workspace, "finish"), mode)
    await cli("queue", pipeline!, `app#${index + 1}`, "--workspace", workspace)
  }
  await cli("queue", "--paused", "dev", "app#6")
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.clock.setFixedTime(new Date(Date.now() + 12 * 60000))
  await page.goto((await cli("open", "--print")).stdout.trim())
  const button = (name: RegExp) => page.getByRole("button", { name })
  await button(/^All · 3.*oldest 12m/).waitFor()
  await button(/^Cheap-test · 0/).waitFor()
  for (const group of ["Running", "Waiting", "Done", "Quick", "Read, then decide", "Needs thought"])
    await page.getByRole("heading", { name: `${group} · 1` }).waitFor()
  await page.getByLabel("Notes", { exact: true }).fill("Keep this draft")
  await button(/^Dev · 1/).click()
  assert.equal(await page.getByLabel("Notes", { exact: true }).isVisible(), false)
  await button(/^Retry$/).waitFor()
  await button(/^Context$/).click()
  await page.getByText("Retry starts a fresh Session.").waitFor()
  await button(/^Review · 1/).click()
  assert.equal(await page.getByLabel("Notes", { exact: true }).inputValue(), "Keep this draft")
  await page.getByRole("link", { name: "prepare" }).click()
  const step = page.getByRole("listitem").filter({ hasText: "prepare: done" })
  await step.getByText("Handoff", { exact: true }).waitFor()
  await step.getByText("Diff (2)").click()
  await step.getByText("new value").waitFor()
  await step.getByText("-old +new", { exact: true }).waitFor()
})

test("only one connected tab receives each live alert and clicking selects All", async t => {
  const { cli, adopt, configure } = fixture(t)
  configure({ dev, planning: dev })
  await cli("queue", "--paused", "planning", "app#1")
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL })
  t.after(() => browser.close())
  const context = await browser.newContext()
  const alerts: string[] = []
  await context.exposeFunction("recordAlert", (title: string) => alerts.push(title))
  await context.addInitScript(() => {
    Object.assign(window, { Notification: class {
      static permission = "granted"
      constructor(title: string, options?: NotificationOptions) {
        Reflect.get(window, "recordAlert")(options ? JSON.stringify(options) : title)
        Object.assign(window, { lastAlert: this })
      }
      close() {}
    } })
  })
  const first = await context.newPage()
  const second = await context.newPage()
  for (const page of [first, second]) {
    page.setDefaultTimeout(5000)
    await page.goto((await cli("open", "--print")).stdout.trim())
    await page.getByText("Alerts on").waitFor()
    await page.getByRole("button", { name: /Planning · 0/ }).click()
  }
  const arrive = async (n: number, mode: string) => {
    const { workspace } = adopt()
    if (mode === "gate") writeFileSync(join(workspace, "draft"), JSON.stringify({ items: [
      { id: "post", target: { kind: "jira-comment", locator: "APP-12" }, content: "Private", why: "Context" },
    ] }))
    writeFileSync(join(workspace, "finish"), mode)
    await cli("queue", "dev", `app#${n}`, "--workspace", workspace)
    await second.getByRole("button", { name: new RegExp(`All · ${n - 1}`) }).waitFor()
  }
  await arrive(2, "native")
  await first.evaluate(() => Reflect.get(window, "lastAlert").onclick())
  await first.getByText("Plan release").waitFor()
  await arrive(3, "gate")
  await arrive(4, "blocked")
  await first.close()
  await arrive(5, "failed")
  const stopped = adopt().workspace
  const { id } = JSON.parse((await cli("queue", "dev", "app#6", "--workspace", stopped)).stdout)
  await second.getByRole("heading", { name: "Running · 1" }).waitFor()
  await cli("stop-step", id)
  await second.getByRole("button", { name: /All · 5/ }).waitFor()
  await second.reload()
  await second.getByText("Alerts on").waitFor()
  await second.getByRole("button", { name: /All · 5/ }).waitFor()
  assert.deepEqual(alerts, ["Question: 3", "Gate: 1", "Failure: 1"])
})
