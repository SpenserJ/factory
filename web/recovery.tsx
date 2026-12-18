import { useState } from "react";
import { useMutation, useMutationState } from "@tanstack/react-query";
import { pendingGate, type Run } from "@factory/shared";
import { refresh, request } from "./client.ts";

export function ArchiveControls({ run }: { run: Run }) {
  const [confirming, setConfirming] = useState(false);
  const refusal = run.archiveRefusal;
  const action = useMutation({
    mutationFn: (choice: string) =>
      request(`/archive/${run.id}/${run.runId ?? run.id}/${choice}${refusal ? `/${refusal.id}` : ""}`, "POST"),
    onSuccess: () => setConfirming(false),
    onSettled: refresh,
  });
  return (
    <>
      {refusal ? (
        <>
          <p role="alert">Workspace removal refused: {refusal.message}</p>
          {refusal.reason?.endsWith("-content") && (
            <p>
              The Suite checks content before Git, so uncommitted changes and unpushed commits have not been checked.
              Delete anyway skips those checks too.
            </p>
          )}
          {refusal.canForce && (
            <button type="button" disabled={action.isPending} onClick={() => action.mutate("delete")}>
              Delete anyway
            </button>
          )}
          <button type="button" disabled={action.isPending} onClick={() => action.mutate("keep")}>
            Keep Workspace
          </button>
          <button type="button" disabled={action.isPending} onClick={() => action.mutate("cancel")}>
            Cancel
          </button>
        </>
      ) : confirming ? (
        <>
          <p>
            Archive this Task?{" "}
            {run.workspaceOwnership === "factory"
              ? "The factory will try to delete this Workspace after checking for local work."
              : "The Workspace will be kept."}
          </p>
          <button type="button" disabled={action.isPending} onClick={() => action.mutate("confirm")}>
            Confirm archive
          </button>
          <button type="button" disabled={action.isPending} onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" onClick={() => setConfirming(true)}>
          Archive
        </button>
      )}
      {action.error && <p role="alert">{action.error.message}</p>}
    </>
  );
}

export function RecoveryControls({ run, generation }: { run: Run; generation: number }) {
  // A pending request can outlive the card when a Task changes groups.
  const mutationKey = ["recovery", run.runId ?? run.id];
  const error = useMutationState({ filters: { mutationKey }, select: (m) => m.state.error }).at(-1);
  const action = useMutation({
    mutationKey,
    mutationFn: (command: string) => request(`/${command}/${run.id}/${generation}`, "POST"),
    onSettled: refresh,
  });
  const command = run.status === "blocked" ? "clear" : run.status === "failed" ? "retry" : "stop-step";
  return (
    <>
      {!pendingGate(run.batch) && ["running", "waiting", "blocked", "failed"].includes(run.status) && (
        <button type="button" disabled={action.isPending} onClick={() => action.mutate(command)}>
          {command === "clear" ? "Clear" : command === "retry" ? "Retry" : "Stop Step"}
        </button>
      )}
      {(pendingGate(run.batch) || !["done", "failed", "cancelled"].includes(run.status)) && (
        <button type="button" disabled={action.isPending} onClick={() => action.mutate("cancel")}>
          Cancel Run
        </button>
      )}
      {error && <p role="alert">{error.message}</p>}
    </>
  );
}

export function AttemptHistory({ attempts }: { attempts: Run["attempts"] }) {
  return attempts?.map((attempt, index) => (
    <details key={attempt.log}>
      <summary>
        Attempt {index + 1}: {attempt.status}
      </summary>
      <div>
        Session {attempt.sessionId}, log: <code>{attempt.log}</code>
      </div>
      <pre>{attempt.handoff ?? attempt.error}</pre>
    </details>
  ));
}
