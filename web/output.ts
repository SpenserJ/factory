import type { Question, Run, RunStep } from "@factory/shared";
import { client, request } from "./client.ts";

export type Output = Pick<Run, "runId" | "generation"> & {
  sessionId?: string;
  sessionOutput?: string;
  sessionEvents?: NonNullable<Question["context"]>["events"];
  output: string;
  diffs: { path: string; before: string; after: string }[];
};

export function outputQuery(id: string, attempt: number, runId: string) {
  return {
    queryKey: ["run", id, runId, attempt],
    queryFn: async (): Promise<Record<string, Output>> => {
      const run = await request(`/runs/${id}`);
      return run.steps
        ? Object.fromEntries(
            run.steps.map(({ name, sessionId, sessionOutput, sessionEvents, output, diffs }: RunStep & Output) => [
              name,
              { runId: run.runId, generation: run.generation, sessionId, sessionOutput, sessionEvents, output, diffs },
            ]),
          )
        : { [run.step]: run };
    },
    staleTime: Infinity,
  };
}

export async function appendOutput({
  id,
  runId,
  sessionId,
  step,
  attempt,
  offset,
  text,
}: {
  id: string;
  runId: string;
  sessionId: string;
  step: string;
  attempt: number;
  offset: number;
  text: string;
}) {
  const query = outputQuery(id, attempt, runId);
  if (!client.getQueryCache().find(query)?.isActive()) {
    await client.invalidateQueries(query);
    return;
  }
  // A chunk can arrive while the initial or reconnect snapshot is in flight.
  await client.ensureQueryData(query);
  if (client.isFetching(query)) await client.fetchQuery({ ...query, staleTime: 0 });
  const outputs = client.getQueryData<Record<string, Output>>(query.queryKey);
  const current = outputs?.[step];
  if (
    !text ||
    !current ||
    current.output.length < offset ||
    current.sessionId !== sessionId ||
    current.runId !== runId ||
    current.generation !== attempt
  )
    return client.invalidateQueries(query);
  if (current.output.length !== offset) return;
  const events = current.sessionEvents ?? [];
  client.setQueryData(query.queryKey, {
    ...outputs,
    [step]: {
      ...current,
      output: current.output + text,
      sessionOutput: current.sessionOutput === undefined ? undefined : current.sessionOutput + text,
      sessionEvents: [...events, { id: String(events.length), kind: "assistant", text }],
    },
  });
}
