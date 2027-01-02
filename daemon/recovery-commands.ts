import { pendingGate, type RecoveryCommand, type Run } from "@factory/shared";
import { cancelled } from "./run.ts";
import type { createTasks } from "./tasks.ts";

type Tasks = Pick<ReturnType<typeof createTasks>, "run" | "isStarting" | "request" | "saveRun" | "kickoff">;
type Session = { runId: string; stop(cancel: boolean): Promise<Run> };

export function createRecoveryCommands(tasks: Tasks, active: ReadonlyMap<string, Session>) {
  return function recover(command: RecoveryCommand, id: string, target: Pick<Run, "runId" | "generation">) {
    const run = tasks.run(id);
    if (!run) return;
    if (run.runId !== target.runId || run.generation !== target.generation)
      return "Run or Step attempt changed. Check the current Task before trying again.";
    if (tasks.isStarting(run)) return "Run in progress";
    if (tasks.request(id)) return "Task already queued";

    const session = active.get(id);
    if (session && session.runId !== run.runId) return "Run changed. Check the current Task before trying again.";
    if (command === "stop-step") return session ? session.stop(false) : "Step is not running";
    if (command === "cancel") {
      if (session) return session.stop(true);
      if (!pendingGate(run.batch) && !["blocked", "gate", "wait"].includes(run.status)) return "Step is not running";
      const result = cancelled(run);
      tasks.saveRun(result);
      return result;
    }
    if (session) return "Run in progress";
    if (run.routing?.pending) return "Cancel the Run or allow one extra visit";
    if (pendingGate(run.batch)) return "Resolve the posting Gate first";
    if (command === "clear" && run.status !== "blocked") return "Clear requires a blocked Step";
    if (command === "retry" && run.status !== "failed") return "Retry requires a failed Step";
    return tasks.kickoff(run);
  };
}
