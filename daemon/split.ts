import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveRequest, splitDraft, type Batch, type Run } from "@factory/shared";
import { loadConfig } from "@factory/shared/local";
import { blockers } from "./blockers.ts";
import { issueRef } from "./wayfinder.ts";

export function clearedMap(run: Run) {
  const chart = run.steps.find((step) => step.name === "chart.post");
  const url = chart?.batch?.posted.find((p) => p.id === "map")?.url;
  if (!url) throw Error("Missing cleared map receipt");
  return url;
}

export function splitBatch(raw: unknown, map: string): Batch {
  const { items } = splitDraft.parse(raw);
  const repo = issueRef(map).split("#")[0]!;
  const byId = new Map(items.map((item) => [item.id, item]));
  if (byId.size !== items.length) throw Error("Draft IDs must be unique");
  const ordered: typeof items = [];
  const visiting = new Set<string>();
  const seen = new Set<string>();
  function visit(id: string) {
    if (seen.has(id)) return;
    if (visiting.has(id)) throw Error(`Dependency cycle at ${id}`);
    const item = byId.get(id);
    if (!item) throw Error(`Missing blocker ${id}`);
    const { target, content, blockedBy } = item;
    if (target.locator.toLowerCase() !== repo) throw Error(`Split in the map repository: ${repo}`);
    const links = content.match(/https:\/\/github\.com\/[\w-]+\/[\w.-]+\/issues\/\d+\b/gi);
    if (!links?.some((url) => url.toLowerCase() === map.toLowerCase().replace(/\/$/, "")))
      throw Error(`Link ${map} in ${id}`);
    if (new Set(blockedBy).size !== blockedBy.length) throw Error(`Repeated blocker in ${id}`);
    visiting.add(id);
    for (const dependency of blockedBy) {
      visit(dependency);
      if (item.include && !byId.get(dependency)!.include) throw Error(`Missing included blocker ${dependency}`);
    }
    visiting.delete(id);
    seen.add(id);
    ordered.push(item);
  }
  for (const item of items) visit(item.id);
  return { items: ordered, posted: [], phase: "preview" };
}

export function splitPost(batch: Batch) {
  return `File implementation issues in the supplied order, never as map children. Use the approved title, full content and labels. Create and verify native GitHub blockedBy links to each blockedBy ID. Never substitute text links. Stop on failure. Record each created URL immediately; never recreate it. Report uncertain writes or incomplete linking as uncertain for reconciliation. Do not change the graph or submit a replacement Draft. Use plain GitHub issue URLs. Confirmed receipts for reference only: ${JSON.stringify(batch.posted)}`;
}

export function splitMapping(batch: Batch, map: string) {
  const mapRef = issueRef(map);
  const repo = mapRef.split("#")[0];
  const refs = new Set([mapRef]);
  const mapping = new Map<string, { ref: string; url: string }>();
  for (const { id, url } of batch.posted) {
    if (!batch.items.some((i) => i.id === id && i.include)) throw Error(`Unexpected receipt ${id}`);
    const ref = issueRef(url);
    if (!ref.startsWith(`${repo}#`) || refs.has(ref)) throw Error(`Unexpected or duplicate receipt ${url}`);
    refs.add(ref);
    mapping.set(id, { ref, url });
  }
  return mapping;
}

export async function verifySplit(batch: Batch, map: string, dir: string, signal: AbortSignal) {
  const mapping = splitMapping(batch, map);
  writeFileSync(join(dir, "POSTED.json"), JSON.stringify(Object.fromEntries(mapping), null, 2));
  for (const item of batch.items) {
    if (!item.include) continue;
    const ref = mapping.get(item.id)!.ref;
    const actual = await blockers(ref, signal, { mapRef: issueRef(map) });
    if (actual !== "clear" && !Array.isArray(actual)) throw Error(`Cannot verify ${ref}`);
    const edges = new Set(actual === "clear" ? [] : actual.map((value) => value.toLowerCase()));
    for (const id of item.blockedBy!) {
      const blocker = mapping.get(id)!.ref;
      if (!edges.has(blocker.toLowerCase()))
        throw Error(`Missing native blocker ${blocker} on ${ref}. Repair before Retry.`);
    }
  }
}

export function splitConfig() {
  const config = loadConfig();
  const dev = config.pipelines.dev;
  const first = dev?.items[0];
  const issue = dev && Object.keys(dev.params)[0];
  if (
    !dev ||
    !issue ||
    first?.kind !== "wait" ||
    first.condition !== "issue-unblocked" ||
    first.issue !== issue ||
    (dev.key && !dev.key.includes(issue)) ||
    Object.entries(dev.params).some(([name, p]) => name !== issue && p.required && !p.default)
  )
    throw Error("Split requires dev keyed by work item, starting with its issue-unblocked Wait");
  return config;
}

export function devRequests(refs: string[]) {
  const config = splitConfig();
  return refs.map((ref) => {
    const { params, key, pulls, steps } = resolveRequest(config, "dev", [ref]);
    if (!steps?.length) throw Error("Split requires an executable dev Pipeline");
    return { pipeline: "dev", params, key, pulls: [...pulls] };
  });
}
