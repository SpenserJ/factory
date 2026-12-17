import assert from "node:assert/strict"
import test from "node:test"
import { dev, fixture } from "./fixture.ts"

test("rejects broken snippets, invalid repo definitions and cyclic vars before reservation", async t => {
  const { cli, configure } = fixture(t)
  const queue = () => cli("queue", "--paused", "dev", "app#2")
  configure({ dev: { ...dev, repos: ["not a repo"] } })
  await assert.rejects(queue(), /invalid repo/i)
  configure({ dev: { ...dev, vars: { a: "{{.b}}", b: "{{.a}}" } } })
  await assert.rejects(queue(), /cycle/i)
  configure({ dev }, { bad: "{{template \"missing\" .}}" })
  await assert.rejects(queue(), /missing/i)
})

test("concurrent queue reserves one canonical key across restart until removed", async t => {
  const { cli } = fixture(t)
  const queue = (issue: string) => cli("queue", "dev", issue, "--paused")
  const attempts = await Promise.allSettled([queue("app#1"), queue("Example/App#1")])
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1)
  await cli("stop")
  await assert.rejects(queue("https://github.com/example/app/issues/1"), /already paused/i)
  const [request] = JSON.parse((await cli("list")).stdout)
  assert.deepEqual(request.key, { issue: "example/app#1" })
  await cli("remove", request.id)
  assert.deepEqual(JSON.parse((await cli("list")).stdout), [])
  await queue("app#1")
})

test("queue validates even unused pipelines and never prompts on pipes", async t => {
  const { cli, configure } = fixture(t)
  const queue = (...args: string[]) => cli("queue", "--paused", "dev", ...args)
  configure({ dev, other: { ...dev, items: [...dev.items, ...dev.items] } })
  await assert.rejects(queue("app#1"), /other.*duplicate.*implement/i)
  configure({ dev })
  await assert.rejects(queue(), /missing.*issue/i)
  await assert.rejects(queue("not-an-issue"), /invalid.*work-item/i)
  configure({ dev: { ...dev, key: ["note"] } })
  await assert.rejects(queue("app#1"), /key.*note/i)
})
