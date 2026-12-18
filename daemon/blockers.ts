import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { CheckError } from "./scheduler.ts"

const execute = promisify(execFile)
const query = `query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    issue(number:$number) {
      blockedBy(first:100) { totalCount pageInfo { hasNextPage } nodes { id state } }
    }
  }
}`

function retryAt(headers: string) {
  const retry = /^retry-after:\s*(.+)$/im.exec(headers)?.[1]?.trim()
  const reset = /^x-ratelimit-reset:\s*(\d+)/im.exec(headers)?.[1]
  const exhausted = /^x-ratelimit-remaining:\s*0\s*$/im.test(headers)
  return Math.max(exhausted && reset ? Number(reset) * 1000 : 0,
    !retry ? 0 : /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry) || 0)
}

async function jiraBlockers(issue: string, signal: AbortSignal) {
  const { stdout } = await execute("acli", ["jira", "workitem", "view", issue, "--json", "--fields", "issuelinks"],
    { signal, timeout: 30000 })
  const item = JSON.parse(stdout)
  const links = item?.fields?.issuelinks
  if (item?.key !== issue || !Array.isArray(links)) return "unknown"
  let blocked = false
  for (const link of links) {
    const inward = link?.inwardIssue
    const outward = link?.outwardIssue
    if ((inward == null) === (outward == null)) return "unknown"
    const linked = inward ?? outward
    if (typeof linked !== "object" || Array.isArray(linked)) return "unknown"
    const label = inward ? link.type?.inward : link.type?.outward
    if (typeof label !== "string" || !label.trim()) return "unknown"
    if (label.trim().toLowerCase() !== "is blocked by") continue
    const category = linked.fields?.status?.statusCategory?.key
    if (category === "new" || category === "indeterminate") blocked = true
    else if (category !== "done") return "unknown"
  }
  return blocked ? "blocked" : "clear"
}

export async function blockers(issue: string, signal: AbortSignal) {
  if (!issue.includes("#")) return jiraBlockers(issue, signal)
  const [owner, repo, number] = issue.split(/[/#]/)
  const { stdout } = await execute("gh", ["api", "graphql", "--hostname", "github.com", "--include",
    "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`],
    { signal, timeout: 30000 }).catch(error => {
      throw new CheckError(error.stderr?.trim() || error.message, retryAt(error.stdout ?? ""))
    })
  const separator = /\r?\n\r?\n/.exec(stdout)
  const headers = stdout.slice(0, separator?.index)
  if (!separator || !/^HTTP\/\S+ 200\b/.test(headers))
    throw new CheckError("Unexpected GitHub response", retryAt(headers))
  const response = JSON.parse(stdout.slice(separator.index).trim())
  if (response.errors) throw new CheckError("GitHub returned GraphQL errors", retryAt(headers))
  const connection = response.data?.repository?.issue?.blockedBy
  const nodes = connection?.nodes
  if (!Array.isArray(nodes) || connection.pageInfo?.hasNextPage !== false ||
      connection.totalCount !== nodes.length || new Set(nodes.map(node => node?.id)).size !== nodes.length ||
      nodes.some(node => !node?.id || !["CLOSED", "OPEN"].includes(node.state))) return "unknown"
  return nodes.some(node => node.state === "OPEN") ? "blocked" : "clear"
}
