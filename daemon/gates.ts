import { type Decision, pendingGate, type Run, type Selections } from "@factory/shared";
import type { createTasks } from "./tasks.ts";

type Tasks = Pick<ReturnType<typeof createTasks>, "run" | "isStarting" | "kickoff" | "select" | "approveMerge">;

export function mergeGate(run: Run) {
  return run.status === "gate" && !!run.hold?.mergeGate && !!run.poll?.readiness;
}

export function createGates(tasks: Tasks, active: { has(id: string): boolean }) {
  function eligible(id: string, generation: number) {
    const run = tasks.run(id);
    if (run && run.generation === generation && !tasks.isStarting(run) && !active.has(run.id)) return run;
  }

  return {
    posting(id: string, choice: Decision) {
      const run = eligible(id, choice.generation);
      if (!run || !pendingGate(run.batch)) return "Gate no longer pending";
      return tasks.kickoff(run, run.workspace, choice);
    },
    findings(id: string, choice: { generation: number; items: Selections }) {
      const run = eligible(id, choice.generation);
      if (run?.status !== "gate" || !run.findings?.length) return "Findings Gate no longer pending";
      return tasks.select(run, choice.items);
    },
    merge(id: string, runId: string, generation: number) {
      const run = eligible(id, generation);
      if (!run || run.runId !== runId || !mergeGate(run)) return "Merge Gate no longer pending";
      return tasks.approveMerge(run);
    },
  };
}
