import assert from "node:assert/strict"
import { mkdirSync, renameSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { dev, fixture } from "./fixture.ts"

test("queue separates options from string parameters and passes everything after -- literally", async t => {
  const { cli, configure, adopt } = fixture(t)
  const { workspace } = adopt()
  const string = { type: "string" }
  configure({ dev: { ...dev, params: { ...dev.params, value: string, first: string, second: string } } })
  const { stdout } = await cli("queue", "--paused", "dev", "app#27", "--workspace", workspace,
    "001", "false", "--", "--help", "--paused")
  const request = JSON.parse(stdout)
  assert.equal(request.workspace, workspace)
  assert.deepEqual(request.params, {
    issue: "example/app#27", note: "001", value: "false", first: "--help", second: "--paused",
  })
  assert.deepEqual(JSON.parse((await cli("list")).stdout), [request])
  await assert.rejects(cli("queue", "dev", "app#28", "--paused", "false", "001", "a", "b", "c"), /too many parameters/i)
})

for (const xdg of ["custom", "", "relative"]) {
  test(`queue reads ${xdg === "custom" ? "XDG config" : `~/.config for ${xdg || "empty"} XDG_CONFIG_HOME`}`, async t => {
    const { home, cli, env } = fixture(t)
    const root = join(home, xdg === "custom" ? "custom" : ".config")
    const dir = join(root, "factory")
    mkdirSync(dir, { recursive: true })
    renameSync(join(home, "config.json"), join(dir, "config.json"))
    Object.assign(env, { HOME: home, FACTORY_HOME: undefined, XDG_CONFIG_HOME: xdg === "custom" ? root : xdg })
    const result = await cli("queue", "--paused", "dev", "app#1")
    assert.equal(JSON.parse(result.stdout).key.issue, "example/app#1")
  })
}

test("nested snippets inherit params and templated repos must resolve to repositories", async t => {
  const { cli, configure } = fixture(t)
  configure({ dev: { ...dev, brief: '{{template "goal" .}}', repos: ["{{.note}}"] } },
    { goal: '{{template "context" .}}', context: "Fix {{.issue}}" })
  const queue = (repo: string) => cli("queue", "--paused", "dev", "app#4", repo)
  await assert.rejects(queue("invalid repo"), /invalid repo/i)
  await queue("example/app")
})

test("repository and document aliases share a key without collapsing query values", async t => {
  const { cli, configure } = fixture(t)
  configure({ review: { ...dev, params: { repo: { type: "repo" }, doc: { type: "url" } }, brief: "Review" } })
  const queue = (repo: string, doc: string) => cli("queue", "--paused", "review", repo, doc)
  await queue("git@github.com:Example/App.git", "https://docs.google.com/document/d/abc/edit")
  await assert.rejects(queue("https://github.com/example/app", "https://docs.google.com/document/d/abc/preview"), /already paused/i)
  await queue("app", "https://example.org/?path=a/")
  await queue("app", "https://example.org/?path=a")
})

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
  configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "Implement", prompt: "/again" }] } })
  await assert.rejects(queue("app#1"), /duplicate.*Implement/i)
  configure({ dev })
  await assert.rejects(queue(), /missing.*issue/i)
  await assert.rejects(queue("not-an-issue"), /invalid.*work-item/i)
  configure({ dev: { ...dev, key: ["note"] } })
  await assert.rejects(queue("app#1"), /key.*note/i)
})
