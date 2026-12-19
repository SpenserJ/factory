import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { Activation, RequestRecord, Run } from "@factory/shared";
import { queryKey, refresh, request } from "./client.ts";
import { identity } from "./sources.tsx";

type Inspection = {
  triggers: Record<string, Activation["rule"]>;
  schedules: Record<string, { nextCheck: number; timeZone: string }>;
  activations: Activation[];
  errors: { sourceRun: string; error: string }[];
};

function when(at: number, timeZone?: string) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, { timeZone })}</time>;
}

function selection(rule: Activation["rule"]) {
  const mode = rule.selection ? "Wait for one" : rule.take === "all" ? "Take all" : `Take up to ${rule.take ?? 1}`;
  return `${mode} · ${rule.repo} ${"issue" in rule.target ? "issues" : "PRs"} · ${rule.target.pipeline}`;
}

type Props = { tasks: (Run | RequestRecord)[]; reveal: (id: string) => void };

export function Triggers({ tasks, reveal }: Props) {
  const [open, setOpen] = useState(false);
  const { data, error, isFetching } = useQuery<Inspection>({
    queryKey: [...queryKey, "triggers"],
    queryFn: ({ signal }) => request("/triggers", "GET", undefined, signal),
    enabled: open,
    // Scheduled scans and Claim changes need not change a Task or emit a Task event.
    refetchInterval: 3000,
    retry: false,
  });
  const action = useMutation({
    mutationFn: (path: string) => request(`/triggers/${path}`, "POST"),
    onSettled: refresh,
  });
  const live = new Map(tasks.map((task) => [task.id, task]));
  const pendingSchedules = new Set(
    data?.activations.filter((a) => a.scheduledAt !== undefined && a.result === "pending").map((a) => a.trigger),
  );
  function link(id: string) {
    const task = live.get(id);
    return task ? (
      <a href={`#task-${id}`} onClick={() => reveal(id)}>
        Task {identity(task)} ({id})
      </a>
    ) : (
      <span>Task {id} (unavailable)</span>
    );
  }
  function button(id: string, command: string, label: string) {
    const path = `${id}/${command}`;
    return (
      <button type="button" disabled={action.isPending || !!error} onClick={() => action.mutate(path)}>
        {label}
      </button>
    );
  }
  function activation(a: Activation) {
    const items = a.items ?? [];
    const accepted = items.filter((item) => item.task).length;
    const partial = accepted > 0 && a.result === "failed";
    const active = a.result === "pending" || a.result === "failed";
    const overlap = a.scheduledAt !== undefined && a.result === "failed" && pendingSchedules.has(a.trigger);
    const retry = a.items
      ? items.some(
          (item) => item.result === "failed" && item.claim?.state !== "uncertain" && item.claim?.state !== "releasing",
        )
      : a.result === "failed";
    const next = a.poll?.nextCheck ?? a.nextCheck;
    return (
      <details key={a.id}>
        <summary>
          <strong>{a.trigger}</strong> · {a.result === "pending" && !a.items ? "pending search" : a.result}
          {partial && " · partial success"}
          {!!items.length && ` · ${accepted}/${items.length} accepted`}
          {items.some((item) => item.claim?.state === "uncertain") && " · uncertain ownership"}
          {" · "}
          {a.scheduledAt !== undefined ? <>Scheduled {when(a.scheduledAt)}</> : <>Source Run {a.sourceRun}</>}
        </summary>
        <div>
          Activation {a.id} · {selection(a.rule)}
        </div>
        {a.poll && (
          <div>
            Waiting · last result: {a.poll.result} · failures: {a.poll.failures}
          </div>
        )}
        {next !== undefined && <div>Next check: {when(next)}</div>}
        {a.error && <p role="alert">{a.error}</p>}
        {!a.items && a.selection && (
          <div>
            {a.rule.repo}#{a.selection} {a.task && link(a.task)}
          </div>
        )}
        {active && (
          <div>
            {retry &&
              (overlap
                ? "Retry after the other scheduled Activation finishes. "
                : button(a.id, "retry", "Retry failed work"))}
            {button(a.id, "cancel", "Cancel Activation")} Keeps accepted Tasks and Claims.
          </div>
        )}
        {items.map(({ id, selection, result, error, claim, task, nextCheck }) => {
          const available = !task && (result !== "pending" || nextCheck !== undefined);
          return (
            <div className="activation-item" key={id}>
              <strong>
                {a.rule.repo}#{selection}
              </strong>{" "}
              · {result} · {id}
              {claim && (
                <div>
                  Claim: {claim.state} ({claim.login})
                </div>
              )}
              {nextCheck !== undefined && <div>Next check: {when(nextCheck)}</div>}
              {error && error !== a.error && <p role="alert">{error}</p>}
              {task && link(task)}
              {available && claim?.state === "uncertain" && (
                <div>
                  {button(id, "confirm", "Confirm ownership")}
                  {button(id, "reject", "Reject ownership")}
                  Check who assigned the issue before confirming. Rejection leaves GitHub untouched.
                </div>
              )}
              {available && claim?.state === "verified" && (
                <div>
                  {button(id, "release", "Release Claim")}
                  Cancels this replacement and removes only {claim.login} from the issue.
                </div>
              )}
            </div>
          );
        })}
      </details>
    );
  }
  return (
    <details className="triggers" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Triggers and Activations</summary>
      {error && <p role="alert">{error.message}</p>}
      {action.error && <p role="alert">{action.error.message}</p>}
      {!data && isFetching && <p>Loading...</p>}
      {open && data && (
        <>
          {!Object.keys(data.triggers).length && <p>No configured Triggers.</p>}
          {Object.entries(data.triggers).map(([name, rule]) => {
            const schedule = data.schedules[name];
            return (
              <div key={name}>
                <strong>{name}</strong>
                {rule.enabled === false && " (disabled)"} · {selection(rule)} ·{" "}
                {"cron" in rule.source ? rule.source.cron : `After ${rule.source.pipeline}`}
                {schedule && (
                  <>
                    {" "}
                    ({schedule.timeZone}) · Next occurrence: {when(schedule.nextCheck, schedule.timeZone)}
                  </>
                )}
              </div>
            );
          })}
          {data.errors.map(({ sourceRun, error }) => (
            <p key={sourceRun} role="alert">
              Source Run {sourceRun}: {error}
            </p>
          ))}
          {data.activations.toReversed().map(activation)}
        </>
      )}
    </details>
  );
}
