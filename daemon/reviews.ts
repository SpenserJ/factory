import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defined, devFindings, type Kickoff, type RunStep } from "@factory/shared";

export const reviewDir = join(import.meta.dirname, "review");

export function reviewPrompt(role: RunStep["reviewRole"], kickoff: Kickoff, earlier: RunStep[]) {
  if (role === "review")
    return `
Review independently. Read the implementation issue from ${JSON.stringify(kickoff.params)}, the Brief and the full diff in ${kickoff.primaryRepo ?? "the primary checkout"} from ${kickoff.startingSha} through the working tree, including untracked source files. If the branch has since integrated newer base branch commits, start from its merge-base with the base branch instead, so only this Task's changes are reviewed. Only write your own output files. Do not consult other Step outputs or transcripts.
Instead of a walkthrough or posts, list every Finding in the decisions field of complete_step and write FINDINGS.json, an array like:
[{"id":"F1","severity":"high","rank":1,"category":"correctness","title":"Short title","location":{"path":"file.ts","line":1},"body":"Why this matters","recommendation":{"action":"keep","reason":"Why"}}]
Use unique F-number IDs, your own severity, rank 1 (highest) to 3, keep or drop. Location may include startLine and side LEFT or RIGHT, or use {"surface":"..."} instead. Optional priorUrl for repeats. Write [] for no Findings. Leave decisions to address-review.`;
  if (role !== "address") return "";
  const paths = earlier
    .filter((s) => s.reviewRole === "review")
    .map((s) => `${s.name}: ${s.folder}/${s.name}/FINDINGS.json`);
  return `
Use the factory address-review skill at ${reviewDir}/.github/skills/address-review/SKILL.md. Read it directly if not listed.
${paths.join("\n")}`;
}

export function validateReview(step: RunStep, dir: string, decisions: string[], steps: RunStep[]) {
  if (step.reviewRole === "review") {
    if (existsSync(join(dir, "DRAFT.json"))) throw Error("Remove DRAFT.json. Return Findings only.");
    const items = devFindings.parse(JSON.parse(readFileSync(join(dir, "FINDINGS.json"), "utf8")));
    step.findingIds = items.map((item) => item.id);
  }
  if (step.reviewRole !== "address") return;
  const missing = new Set(
    steps.filter((s) => s.reviewRole === "review").flatMap((s) => defined(s.findingIds).map((id) => `${s.name}:${id}`)),
  );
  for (const line of decisions) {
    const match = /^- (\S+:F\d+) (accept|reject):\s*\S/.exec(line);
    if (match && !missing.delete(defined(match[1]))) throw Error(`Unknown or duplicate decision: ${match[1]}`);
  }
  if (missing.size)
    throw Error(`Missing decisions: ${[...missing].join(", ")}. Use "- reviewer:F1 accept: reason" or reject.`);
}
