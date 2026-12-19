import type { Activation } from "@factory/shared";
import { z } from "zod";
import { CheckError } from "./scheduler.ts";

export const user = z.object({ login: z.string().min(1).toLowerCase() });
const issue = z.object({
  number: z.int().positive(),
  repository_url: z.string().toLowerCase(),
  created_at: z.iso.datetime(),
  pull_request: z.unknown().optional(),
  state: z.enum(["open", "closed"]),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  assignees: z.array(user),
  sub_issues_summary: z.unknown().optional(),
  issue_dependencies_summary: z.unknown().optional(),
});
type Issue = z.infer<typeof issue>;

export function holdsClaim(item: NonNullable<Activation["items"]>[number]) {
  return item.claim && !item.task && item.claim.state !== "released" && item.claim.state !== "rejected";
}

export function issues(pages: unknown) {
  return z
    .array(z.array(issue))
    .nonempty()
    .parse(pages)
    .flat()
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
}

export function currentIssue(value: unknown, repo: string, number: number) {
  const current = issue.parse(value);
  if (
    current.number !== number ||
    current.repository_url !== `https://api.github.com/repos/${repo}` ||
    current.pull_request
  )
    throw Error(`Expected GitHub issue ${repo}#${number}`);
  return current;
}

const children = z.object({ total: z.int().nonnegative() });
const dependencies = z.object({ blocked_by: z.int().nonnegative() });

export function eligibleIssue(candidate: Issue, repo: string, label: string) {
  const labels = candidate.labels.map((l) => (typeof l === "string" ? l : l.name).toLowerCase());
  if (
    candidate.pull_request ||
    candidate.repository_url !== `https://api.github.com/repos/${repo}` ||
    candidate.state !== "open" ||
    labels.includes("spec") ||
    !labels.includes(label.toLowerCase())
  )
    return false;
  const total = children.safeParse(candidate.sub_issues_summary).data?.total;
  const open = dependencies.safeParse(candidate.issue_dependencies_summary).data?.blocked_by;
  if (total || open) return false;
  if (total !== 0 || open !== 0)
    throw new CheckError(`Unknown sub-issue or blocker count for ${repo}#${candidate.number}`);
  return true;
}

export function soleAssignee(candidate: Issue, login: string) {
  return candidate.assignees.length === 1 && candidate.assignees[0]!.login === login;
}
