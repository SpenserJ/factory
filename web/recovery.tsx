import { useMutation } from "@tanstack/react-query"
import type { Run } from "@factory/shared"
import { refresh, request } from "./client.ts"

export function RecoveryControls({ run, generation }: { run: Run, generation: number }) {
  const action = useMutation({
    mutationFn: (command: string) => request(`/${command}/${run.id}/${generation}`, "POST"),
    onSettled: refresh,
  })
  const command = run.status === "blocked" ? "clear" : run.status === "failed" ? "retry" : "stop-step"
  return <>
    {["running", "waiting", "blocked", "failed"].includes(run.status) && <button disabled={action.isPending} onClick={() => action.mutate(command)}>
      {command === "clear" ? "Clear" : command === "retry" ? "Retry" : "Stop Step"}
    </button>}
    {!["done", "failed", "cancelled"].includes(run.status) &&
      <button disabled={action.isPending} onClick={() => action.mutate("cancel")}>Cancel Run</button>}
    {action.error && <p role="alert">{action.error.message}</p>}
  </>
}

export function AttemptHistory({ attempts }: { attempts: Run["attempts"] }) {
  return attempts?.map((attempt, index) => <details key={attempt.log}>
    <summary>Attempt {index + 1}: {attempt.status}</summary>
    <div>Session {attempt.sessionId}, log: <code>{attempt.log}</code></div>
    <pre>{attempt.handoff ?? attempt.error}</pre>
  </details>)
}
