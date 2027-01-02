import { expect, test, vi } from "vitest";
import { createRecoveryCommands } from "../daemon/recovery-commands.ts";
import type { Run } from "../shared/index.ts";

const run: Run = {
  id: "task",
  runId: "run",
  generation: 3,
  number: 1,
  pipeline: "dev",
  params: {},
  key: {},
  workspace: "/workspace",
  startingSha: "abc",
  priorInputs: [],
  inputs: { brief: "", prompt: "" },
  status: "running",
  sessionId: "session",
  log: "",
  step: "implement",
  steps: [],
  remainingHolds: [],
};
const posting: Run = { ...run, status: "waiting", batch: { phase: "preview", items: [], posted: [] } };

function setup(current: Run, busy?: "starting" | "queued" | "live" | "other") {
  const stop = vi.fn(async () => current);
  const saveRun = vi.fn((saved: Run) => saved);
  const kickoff = vi.fn(async () => run);
  const session = { runId: busy === "live" ? current.runId : "other", stop };
  const active = new Map(busy === "live" || busy === "other" ? [[run.id, session]] : []);
  const recover = createRecoveryCommands(
    {
      run: (id) => (id === current.id ? current : undefined),
      isStarting: () => busy === "starting",
      request: () => (busy === "queued" ? current : undefined),
      saveRun,
      kickoff,
    },
    active,
  );
  return { recover, stop, saveRun, kickoff };
}

test.each(["cancel", "stop-step"] as const)("%s stops the targeted live Session", async (command) => {
  const { recover, stop } = setup(run, "live");
  await recover(command, run.id, run);
  expect(stop).toHaveBeenCalledExactlyOnceWith(command === "cancel");
});

test("Cancel saves a blocked Run, Gate or Wait without a Session", async () => {
  for (const current of [posting, ...(["blocked", "gate", "wait"] as const).map((status) => ({ ...run, status }))]) {
    const { recover, saveRun } = setup(current);
    const result = await recover("cancel", run.id, run);
    expect(result).toMatchObject({ runId: run.runId, status: "cancelled", batch: undefined });
    expect(saveRun).toHaveBeenCalledExactlyOnceWith(result);
  }
});

test.each(["retry", "clear"] as const)("%s starts the eligible attempt", async (command) => {
  const current: Run = { ...run, status: command === "retry" ? "failed" : "blocked" };
  const { recover, kickoff } = setup(current);
  expect(await recover(command, run.id, run)).toBe(run);
  expect(kickoff).toHaveBeenCalledExactlyOnceWith(current);
});

test.each(["cancel", "stop-step", "retry", "clear"] as const)(
  "%s refuses stale or busy targets without effects",
  async (command) => {
    const current: Run = {
      ...run,
      status: command === "retry" ? "failed" : command === "clear" ? "blocked" : "running",
    };
    const live = current.status === "running" ? "live" : undefined;
    for (const { recover, stop, saveRun, kickoff } of [
      setup({ ...current, runId: "replacement" }, live),
      setup({ ...current, generation: run.generation + 1 }, live),
      setup(current, "starting"),
      setup(current, "queued"),
      setup(current, "other"),
      setup(run),
    ]) {
      expect(await recover(command, run.id, run)).toBeTypeOf("string");
      expect(stop).not.toHaveBeenCalled();
      expect(saveRun).not.toHaveBeenCalled();
      expect(kickoff).not.toHaveBeenCalled();
    }
  },
);

test.each(["retry", "clear"] as const)(
  "%s cannot bypass a Posting Gate or resume the wrong status",
  async (command) => {
    const status = command === "retry" ? "failed" : "blocked";
    for (const current of [
      { ...posting, status },
      { ...run, status: status === "failed" ? "blocked" : "failed" },
    ] satisfies Run[]) {
      const { recover, kickoff } = setup(current);
      expect(await recover(command, run.id, run)).toBeTypeOf("string");
      expect(kickoff).not.toHaveBeenCalled();
    }
  },
);
