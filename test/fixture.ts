import { execFile, execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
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
  const env = { ...process.env, FACTORY_HOME: home, PATH: `${home}:${process.env.PATH}` }
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["cli/main.ts", ...args], { env, timeout: 8000 })
  function configure(pipelines: object, snippets = {}, defaultModel?: string) {
    writeFileSync(join(home, "config.json"), JSON.stringify({ defaultOwner: "example", defaultModel, pipelines, snippets }))
  }
  configure({ dev })
  t.after(async () => {
    await cli("stop").catch(() => {})
    rmSync(home, { recursive: true })
  })
  function adopt() {
    const executable = join(home, "copilot")
    copyFileSync(new URL("copilot.mjs", import.meta.url), executable)
    chmodSync(executable, 0o700)
    const workspace = realpathSync(mkdtempSync(join(home, "workspace-")))
    const cwd = join(workspace, "example/app")
    mkdirSync(cwd, { recursive: true })
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
    git("init", "-q")
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "--allow-empty", "-m", "initial")
    return { workspace, sha: git("rev-parse", "HEAD") }
  }
  return { home, cli, configure, env, adopt }
}
