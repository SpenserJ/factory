import { execFile } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { promisify } from "node:util"

export const dev = {
  params: { issue: { type: "work-item" }, note: { type: "string", required: false } },
  repos: ["example/app"],
  brief: "Fix {{.issue}}",
  items: [{ kind: "step", name: "implement", prompt: "/implement" }],
}

export function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "factory-"))
  const env = { ...process.env, FACTORY_HOME: home }
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["cli/main.ts", ...args], { env, timeout: 8000 })
  function configure(pipelines: object, snippets = {}) {
    writeFileSync(join(home, "config.json"), JSON.stringify({ defaultOwner: "example", pipelines, snippets }))
  }
  configure({ dev })
  t.after(async () => {
    await cli("stop").catch(() => {})
    rmSync(home, { recursive: true })
  })
  return { home, cli, configure, env }
}
