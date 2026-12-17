#!/usr/bin/env node
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const [command, arg, ...args] = process.argv.slice(2)
const { FACTORY_HOME: home, SEED: seed } = process.env
const dir = join(home, "factory workspaces")
const state = join(home, "catalog")
const catalog = existsSync(state) ? JSON.parse(readFileSync(state)) : []
if (command === "add") {
  assert.ok(catalog.some(w => w.root === process.cwd()))
  mkdirSync(arg, { recursive: true })
  process.exit()
}
assert.equal(process.env.WORKFLOWS_WORKSPACES_ROOT, dir)
if (command === "list") {
  assert.equal(arg, "--json")
  console.log(JSON.stringify(catalog))
  process.exit()
}
if (command === "add-pr") {
  const item = catalog.find(w => w.root === process.cwd())
  assert.ok(item)
  if (arg.startsWith("https://github.com/example/app/")) process.exit()
  mkdirSync("other/lib", { recursive: true })
  writeFileSync("other/lib/pin", arg)
  item.entries.push({ name: "other/lib", role: "context", ref: "topic", pr: { url: arg } })
  writeFileSync(state, JSON.stringify(catalog))
  process.exit()
}
assert.equal(command, "create")
if (existsSync(join(home, "fail-create"))) {
  console.error("clone refused")
  process.exit(1)
}
assert.deepEqual(args.slice(0, 3).map(a => a.toLowerCase()), ["--project", "example/app", "--branch"])
assert.ok(args[3])
const root = join(dir, arg)
mkdirSync(root, { recursive: true })
renameSync(join(seed, "example/app"), join(root, "app"))
const entries = [{ name: "app", role: "feature", ref: args[3] }]
for (let i = 4; i < args.length; i += 2) {
  assert.equal(args[i], "--include")
  mkdirSync(join(root, args[i + 1]), { recursive: true })
  entries.push({ name: args[i + 1], role: "context", ref: "main" })
}
catalog.push({ name: arg, root, entries })
writeFileSync(state, JSON.stringify(catalog))
console.log("Human-readable output only")
