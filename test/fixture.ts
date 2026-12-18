import { execFile, execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

export const dev = {
  params: { issue: { type: "work-item" }, note: { type: "string", required: false } },
  repos: ["example/app"],
  brief: "Fix {{.issue}}",
  items: [{ kind: "step", name: "implement", prompt: "/implement" }],
}

export function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "factory-")))
  const instance = simulated(home)
  stubGitHub(home)
  instance.configure({ dev })
  t.after(async () => {
    await instance.cli("stop").catch(() => {})
    rmSync(home, { recursive: true })
  })
  return instance
}

function stubGitHub(home: string) {
  writeFileSync(join(home, "gh"), `#!/bin/sh
case "$*" in
  config*) echo https ;;
  "api --hostname github.com repos/"*) printf '{"head":{"repo":{"full_name":"%s"}}}\\n' "$(echo "$4" | cut -d/ -f2,3)" ;;
  "api --paginate --slurp "*) echo "[[\\"$4\\"]]" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
}

export function preview(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "factory-checkout-")))
  const script = fileURLToPath(new URL("dev.ts", import.meta.url))
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, [script, ...args], { cwd, timeout: 15000 })
  t.after(async () => {
    await cli("stop")
    rmSync(cwd, { recursive: true })
  })
  return { cli, cwd, script }
}

export function simulated(home: string) {
  const env = { ...process.env, FACTORY_HOME: home, PATH: `${home}:${process.env.PATH}` }
  const script = fileURLToPath(new URL("../cli/main.ts", import.meta.url))
  const cli = (...args: string[]) =>
    promisify(execFile)(process.execPath, [script, ...args], { env, timeout: 8000 })
  function configure(pipelines: object, snippets = {}, defaultModel?: string, triggers = {}) {
    writeFileSync(join(home, "config.json"), JSON.stringify({
      defaultOwner: "example", defaultModel, pipelines, snippets, triggers, workspacesRoot: join(home, "factory workspaces"),
    }))
  }
  function adopt(workspace = realpathSync(mkdtempSync(join(home, "workspace-")))) {
    const executable = join(home, "copilot")
    copyFileSync(new URL("copilot.mjs", import.meta.url), executable)
    chmodSync(executable, 0o700)
    const cwd = join(workspace, "example/app")
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
    if (!existsSync(cwd)) {
      mkdirSync(cwd, { recursive: true })
      git("init", "-q")
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "--allow-empty", "-m", "initial")
    }
    return { workspace, sha: git("rev-parse", "HEAD") }
  }
  function suite() {
    const { workspace, sha } = adopt(join(home, "seed"))
    stubGitHub(home)
    const executable = join(home, "workspaces")
    copyFileSync(new URL("workspaces.mjs", import.meta.url), executable)
    chmodSync(executable, 0o700)
    Object.assign(env, { SEED: workspace })
    return { root: join(home, "factory workspaces"), sha }
  }
  return { home, cli, configure, env, adopt, suite }
}
