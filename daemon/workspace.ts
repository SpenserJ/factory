import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)

type Entry = { name: string, role: string, ref: string, pr?: { url: string } }
type Workspace = { name: string, root: string, entries: Entry[] }

export async function createWorkspace(id: string, repos: string[], root = "~/src/factory-workspaces",
  signal: AbortSignal) {
  const [primary, ...context] = repos
  if (!primary) throw Error("Workspace creation requires a primary repository")
  const dir = resolve(root.replace(/^~(?=\/|$)/, () => homedir()))
  const name = `factory-${id}`
  const env = { ...process.env, WORKFLOWS_WORKSPACES_ROOT: dir }
  const branch = `factory/${id}`
  const prs = context.filter(repo => repo.startsWith("https://"))
  const includes = context.filter(repo => !repo.startsWith("https://"))
  await execute("workspaces", ["create", name, "--project", primary, "--branch", branch,
    ...includes.flatMap(repo => ["--include", repo])], { env, signal })

  // Older Suite versions only provide machine-readable output for list.
  const workspace = join(realpathSync(dir), name)
  async function entries() {
    const { stdout } = await execute("workspaces", ["list", "--json"], { env, signal })
    const listing: Workspace[] = JSON.parse(stdout)
    const item = listing.find(w => w.name === name)
    if (!item || realpathSync(item.root) !== workspace) throw Error(`Workspace not found in ${dir}: ${name}`)
    return item.entries
  }
  const [first] = await entries()
  const repo = primary.toLowerCase()
  if (!first || ![repo, repo.split("/")[1]].includes(first.name.toLowerCase()) ||
      !["feature", "checkout"].includes(first.role) || first.ref !== branch)
    throw Error(`Missing writable primary: ${primary}`)
  for (const pr of prs) await execute("workspaces", ["add-pr", pr], { cwd: workspace, env, signal })
  if (prs.length) {
    const pinned = await entries()
    for (const pr of prs)
      if (!pinned.some(entry => entry.pr?.url.toLowerCase() === pr)) throw Error(`Workspace did not include PR: ${pr}`)
  }
  return { workspace, repoName: first.name }
}
