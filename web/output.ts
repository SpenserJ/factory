import type { OutputChunk, Run, RunStep, SessionEvent } from "@factory/shared";
import { client, request } from "./client.ts";

export type Output = Pick<Run, "runId" | "generation"> & {
  sessionId?: string;
  log?: string;
  sessionOutput?: string;
  sessionEvents?: SessionEvent[];
  output: string;
  diffs: { path: string; before: string; after: string }[];
};

export function currentOutput(output: Output | undefined, run: Pick<Run, "runId" | "generation">, sessionId?: string) {
  return output && output.runId === run.runId && output.generation === run.generation && output.sessionId === sessionId
    ? output
    : undefined;
}

export function outputQuery(id: string, attempt: number, runId: string) {
  return {
    queryKey: ["run", id, runId, attempt],
    queryFn: async (): Promise<Record<string, Output>> => {
      const run = await request(`/runs/${id}`);
      return run.steps
        ? Object.fromEntries(
            run.steps.map(({ name, log, sessionId, sessionOutput, sessionEvents, output, diffs }: RunStep & Output) => [
              name,
              {
                runId: run.runId,
                generation: run.generation,
                log,
                sessionId,
                sessionOutput,
                sessionEvents,
                output,
                diffs,
              },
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
  position,
  tool,
}: OutputChunk & { id: string }) {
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
  const events = current?.sessionEvents ?? [];
  if (
    (!text && tool === undefined) ||
    !current ||
    current.output.length < offset ||
    events.length < position ||
    current.sessionId !== sessionId ||
    current.runId !== runId ||
    current.generation !== attempt
  )
    return client.invalidateQueries(query);
  if (current.output.length > offset || events.length > position) return;
  client.setQueryData(query.queryKey, {
    ...outputs,
    [step]: {
      ...current,
      output: current.output + text,
      sessionOutput: current.sessionOutput === undefined ? undefined : current.sessionOutput + text,
      sessionEvents: [
        ...events,
        { id: String(events.length), kind: tool === undefined ? "assistant" : "tool", text: tool ?? text },
      ],
    },
  });
}
