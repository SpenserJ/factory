import { expect, test, vi } from "vitest";
import { createGates } from "../daemon/gates.ts";
import { findings, type Run } from "../shared/index.ts";
import { first } from "./findings.ts";

const base: Run = {
  id: "task",
  runId: "run",
  generation: 2,
  number: 1,
  pipeline: "review",
  params: {},
  key: {},
  workspace: "/workspace",
  startingSha: "abc",
  priorInputs: [],
  inputs: { brief: "", prompt: "" },
  status: "gate",
  sessionId: "session",
  log: "",
  step: "inspect",
  steps: [],
  remainingHolds: [],
};
const posting: Run = { ...base, status: "waiting", batch: { phase: "preview", items: [], posted: [] } };
const review: Run = { ...base, findings: findings.parse([first]) };
const merge: Run = {
  ...base,
  hold: { kind: "wait", label: "ready-to-merge", after: 1, mergeGate: "Ship" },
  poll: {
    result: "open",
    nextCheck: 60,
    failures: 0,
    readiness: { sha: "abc", review: "APPROVED", mergeStatus: "CLEAN", threads: [] },
  },
};
const approval = { generation: 2, action: "approve" as const, items: [] };
const selection = { generation: 2, items: [{ id: "F1", action: "keep" as const }] };

function setup(run?: Run, busy?: "starting" | "active") {
  const next: Run = { ...base, status: "done" };
  const actions = {
    kickoff: vi.fn(async () => next),
    select: vi.fn(async () => next),
    approveMerge: vi.fn(async () => next),
  };
  const gates = createGates(
    { ...actions, run: (id) => (id === run?.id ? run : undefined), isStarting: () => busy === "starting" },
    new Set(busy === "active" ? [base.id] : []),
  );
  return { gates, actions, next };
}

test("current Gates advance through their own action", async () => {
  const post = setup(posting);
  expect(await post.gates.posting(base.id, approval)).toBe(post.next);
  expect(post.actions.kickoff).toHaveBeenCalledExactlyOnceWith(posting, posting.workspace, approval);

  const triage = setup(review);
  expect(await triage.gates.findings(base.id, selection)).toBe(triage.next);
  expect(triage.actions.select).toHaveBeenCalledExactlyOnceWith(review, selection.items);

  const ship = setup(merge);
  expect(await ship.gates.merge(base.id, base.runId, 2)).toBe(ship.next);
  expect(ship.actions.approveMerge).toHaveBeenCalledExactlyOnceWith(merge);
});

test.each([
  {
    name: "Posting",
    run: posting,
    expired: [{ ...posting, batch: { phase: "complete", items: [], posted: [] } }] satisfies Run[],
    decide: (gates: ReturnType<typeof createGates>) => gates.posting(base.id, approval),
    conflict: "Gate no longer pending",
  },
  {
    name: "Findings",
    run: review,
    expired: [
      { ...review, findings: [] },
      { ...review, status: "done" },
    ] satisfies Run[],
    decide: (gates: ReturnType<typeof createGates>) => gates.findings(base.id, selection),
    conflict: "Findings Gate no longer pending",
  },
  {
    name: "Merge",
    run: merge,
    expired: [
      { ...merge, poll: undefined },
      { ...merge, status: "wait" },
    ] satisfies Run[],
    decide: (gates: ReturnType<typeof createGates>) => gates.merge(base.id, base.runId, 2),
    conflict: "Merge Gate no longer pending",
  },
])(
  "$name rejects missing, stale, non-pending and busy Runs without advancing",
  async ({ run, expired, decide, conflict }) => {
    for (const { gates, actions } of [
      setup(),
      setup({ ...run, generation: 3 }),
      ...expired.map((stale) => setup(stale)),
      setup(run, "starting"),
      setup(run, "active"),
    ]) {
      expect(await decide(gates)).toBe(conflict);
      for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
    }
  },
);

test("Merge rejects a different Run at the same generation", async () => {
  const { gates, actions } = setup(merge);
  expect(await gates.merge(base.id, "previous", 2)).toBe("Merge Gate no longer pending");
  for (const action of Object.values(actions)) expect(action).not.toHaveBeenCalled();
});
