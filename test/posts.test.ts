import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { dev, fixture } from "./fixture.ts"
import type { Run } from "../shared/index.ts"
import { draft } from "../shared/index.ts"

const items = ["first", "second"].map(id => ({
  id, content: `Body ${id}`, why: "Context", target: { kind: "github-issue-comment", locator: "example/app#1" },
}))
const choices = items.map(({ id }) => ({ id, include: true }))
const first = { id: "first", url: "https://github.com/example/app/issues/1#issuecomment-1" }
const second = { id: "second", url: "https://github.com/example/app/issues/1#issuecomment-2" }

test("Draft validation rejects empty content, duplicate IDs and invalid targets", () => {
  for (const change of [{ content: " " }, { id: "second" }, { target: { kind: "merge", locator: "app" } },
    { target: { kind: "github-pr", locator: "" } }, { target: { kind: "jira-comment", locator: "example/app#1" } }])
    assert.throws(() => draft.parse({ items: [{ ...items[0], ...change }, items[1]] }))
})

async function setup(t: TestContext) {
  const { home, adopt, configure, cli } = fixture(t)
  const { workspace } = adopt()
  const put = (file: string, value: unknown) => writeFileSync(join(workspace, file), JSON.stringify(value))
  configure({ dev: { ...dev, items: [...dev.items, { kind: "gate", name: "publish" },
    { kind: "step", name: "next", prompt: "/next" }] } })
  put("draft", { items })
  writeFileSync(join(workspace, "finish"), "")
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout)
  const { origin } = new URL((await cli("open", "--print")).stdout.trim())
  const headers = () => ({ authorization: `Bearer ${readFileSync(join(home, "token"), "utf8")}` })
  async function settled(): Promise<Run> {
    for (let i = 0; i < 100; i++) {
      const run = await (await fetch(`${origin}/runs/${id}`, { headers: headers() })).json() as Run
      if (run.status !== "running") return run
      await wait(40)
    }
    throw Error("Run did not settle")
  }
  async function gate(run: Run, action: string, items: object[], status = 201) {
    const res = await fetch(`${origin}/gate/${id}`, { method: "POST", headers: headers(),
      body: JSON.stringify({ generation: run.generation, action, items }) })
    assert.equal(res.status, status, await res.text())
    return settled()
  }
  return { put, cli, id, workspace, gate, settled, preview: await settled() }
}

test("Gate survives restart, versions send-backs, and retries only known missing posts", async t => {
  const { put, cli, id, workspace, gate, settled, preview } = await setup(t)
  assert.equal(preview.status, "waiting")
  assert.match(preview.steps![0]!.prompt, /Draft even explicitly requested PRs/)
  await cli("stop")
  await cli("show", id)
  put("resume", true)
  const revised = await gate(preview, "send-back", [{ ...choices[0], note: "Shorter" }, choices[1]!])
  assert.equal(revised.sessionId, preview.sessionId)
  assert.notEqual(revised.folder, preview.folder)
  assert.equal(readFileSync(join(workspace, preview.folder!, preview.step, "HANDOFF.md"), "utf8"), preview.handoff)
  assert.match(revised.steps![0]!.prompt, /Shorter/)
  await gate(preview, "approve", choices, 409)
  put("report", { status: "failed", produced: [first.url], posted: [first], missing: ["second"] })
  const partial = await gate(revised, "approve", [choices[0]!, { ...choices[1], note: "Add date" }])
  assert.notEqual(partial.sessionId, revised.sessionId)
  assert.equal(partial.batch?.phase, "retry")
  put("report", { status: "done", produced: [second.url], posted: [second], missing: [] })
  await cli("retry", id)
  const done = await settled()
  assert.equal(done.step, "next")
  const post = done.steps![1]!
  const { args, message } = JSON.parse(readFileSync(join(workspace, post.folder, post.name, "HANDOFF.md.received"), "utf8"))
  assert.ok(args.includes("--add-dir"))
  const skill = join(args[args.indexOf("--add-dir") + 1], ".github/skills/factory-post/SKILL.md")
  assert.ok(message.includes(skill))
  assert.match(readFileSync(skill, "utf8"), /^name: factory-post$/m)
  assert.doesNotMatch(post.prompt, /Body first/)
  assert.match(post.prompt, /Add date/)
  assert.deepEqual(post.batch?.posted, [first, second])
  assert.ok(post.handoff?.includes(first.url) && post.handoff.includes(second.url))
})

test("Skip posting records the decision and continues without a posting Session", async t => {
  const { gate, preview } = await setup(t)
  const done = await gate(preview, "approve", choices.map(({ id }) => ({ id, include: false })))
  assert.equal(done.step, "next")
  assert.equal(done.status, "done")
  const post = done.steps![1]!
  assert.ok(!post.sessionId)
  assert.match(post.handoff!, /Human chose Skip posting/)
  assert.deepEqual(post.batch?.posted, [])
})

test("unknown posts require reconciliation, not blind retry, and completion needs no posting Session", async t => {
  const { put, cli, id, gate, preview, workspace } = await setup(t)
  const revised = await gate(preview, "send-back", choices)
  assert.notEqual(revised.sessionId, preview.sessionId)
  assert.ok(revised.steps![0]!.prompt.includes(preview.handoff!))
  writeFileSync(join(workspace, "finish"), "exit")
  const failed = await gate(revised, "approve", [choices[0]!, { id: "second", include: false }])
  assert.equal(failed.batch?.phase, "reconcile")
  assert.doesNotMatch(failed.steps![1]!.prompt, /Body second/)
  await assert.rejects(cli("retry", id), /Gate/)
  await gate(failed, "reconcile", [], 400)
  put("finish", "")
  const done = await gate(failed, "reconcile", [{ ...first, include: false }])
  assert.equal(done.step, "next")
  assert.equal(done.status, "done")
  assert.ok(!done.steps![1]!.sessionId)
  assert.ok(done.steps![1]!.handoff?.includes(first.url))
})

test("retrying a failed revision keeps the send-back notes", async t => {
  const { cli, id, gate, settled, preview, workspace } = await setup(t)
  writeFileSync(join(workspace, "finish"), "exit")
  const failed = await gate(preview, "send-back", [{ ...choices[0], note: "Shorter" }, choices[1]!])
  assert.equal(failed.status, "failed")
  writeFileSync(join(workspace, "finish"), "")
  await cli("retry", id)
  const revised = await settled()
  assert.equal(revised.batch?.phase, "preview")
  assert.match(revised.steps![0]!.prompt, /Shorter/)
})

test("material changes return to approval without allowing Clear", async t => {
  const { put, cli, id, gate, preview } = await setup(t)
  put("draft", { items: [{ ...items[1], content: "Changed" }] })
  put("report", { status: "blocked", produced: [first.url], posted: [first], missing: ["second"] })
  const blocked = await gate(preview, "approve", choices)
  assert.equal(blocked.batch?.phase, "revise")
  await assert.rejects(cli("clear", id), /Gate/)
  put("report", { status: "done", produced: [second.url], posted: [second], missing: [] })
  const done = await gate(blocked, "approve", [choices[1]!])
  assert.match(done.steps![1]!.prompt, /Changed/)
  assert.deepEqual(done.steps![1]!.batch?.posted, [first, second])
})

test("human confirmation of a missing item preserves known receipts and approved edits", async t => {
  const { put, gate, preview } = await setup(t)
  put("report", { status: "failed", produced: [first.url], posted: [first], missing: [], uncertain: ["second"] })
  const failed = await gate(preview, "approve", [choices[0]!, { ...choices[1], note: "Fix spelling" }])
  assert.equal(failed.batch?.phase, "reconcile")
  await gate(failed, "reconcile", choices, 400)
  put("report", { status: "done", produced: [second.url], posted: [second], missing: [] })
  const done = await gate(failed, "reconcile", [choices[1]!])
  assert.doesNotMatch(done.steps![1]!.prompt, /Body first/)
  assert.match(done.steps![1]!.prompt, /Fix spelling/)
  assert.deepEqual(done.steps![1]!.batch?.posted, [first, second])
})
