import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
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

async function record(t: TestContext, name: string, blocked: boolean) {
  const { home, cli, configure, adopt, suite } = fixture(t)
  suite()
  const { workspace } = adopt()
  const hold = { kind: "wait", condition: "issue-unblocked", intervalSeconds: 1 }
  configure({
    dev: blocked ? { ...dev, items: [...dev.items, hold] } : dev,
    review: { params: { change: { type: "pr" } }, key: ["change"], repos: ["example/app", "{{.change}}"],
      brief: "Review {{.change}}", items: [{ kind: "step", name: "inspect", prompt: "/review" }] },
  }, {}, undefined, {
    nextReview: { source: { pipeline: "dev" }, repo: "other/lib", target: { pipeline: "review", pr: "change" } },
  })
  const pull = { number: 7, created_at: "2026-01-01T00:00:00Z", state: "open", draft: false,
    user: { login: "teammate" }, head: { repo: { full_name: "other/lib" } } }
  writeFileSync(join(home, "gh"), `#!/bin/sh
case "$*" in
  config*) echo https ;;
  "api graphql "*) cat "$FACTORY_HOME/response" ;;
  *" user") echo '{"login":"viewer"}' ;;
  */reviews*) echo '[[]]' ;;
  */pulls/7) echo '${JSON.stringify(pull)}' ;;
  */pulls\\?*) echo '[[${JSON.stringify(pull)}]]' ;;
  *) exit 1 ;;
esac
`)
  response(home, "OPEN")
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
  await page.addInitScript(() => {
    const redact = () => document.querySelectorAll("article > section > div:first-child").forEach(element => {
      if (element.textContent !== "Workspace: example/app at synthetic revision")
        element.textContent = "Workspace: example/app at synthetic revision"
    })
    new MutationObserver(redact).observe(document, { childList: true, subtree: true })
  })
  await page.goto((await cli("open", "--print")).stdout.trim())
  await page.getByText("implement: running").waitFor()
  async function shot(state: string) {
    await page.screenshot({ path: join(output, `${name}-${state}.png`), fullPage: true })
    await wait(1500)
  }
  const activations = async () => JSON.parse((await cli("triggers")).stdout).activations
  await shot("running")
  writeFileSync(join(workspace, "finish"), "")
  if (blocked) {
    await page.getByText("example/app#42: blocked.").waitFor()
    assert.deepEqual(await activations(), [])
    await shot("blocked")
    response(home, "CLOSED")
  }
  await page.getByText("Run 1: done").waitFor()
  await page.getByText("other/lib#7").waitFor()
  const review = page.getByText("inspect: running")
  await review.waitFor()
  await review.evaluate(element => element.scrollIntoView({ behavior: "smooth", block: "center" }))
  const [activation] = await activations()
  assert.equal(activation.sourceRun, id)
  assert.equal(activation.result, "accepted")
  await shot("review")
}

test("a successful Run queues a Peer review", t => record(t, "next-review", false))
test("a final Wait delays Peer review until the blocker clears", t => record(t, "after-wait", true))
