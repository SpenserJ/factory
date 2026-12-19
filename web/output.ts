import type { Run, RunStep } from "@factory/shared";
import { client, request } from "./client.ts";

export type Output = Pick<Run, "runId" | "generation"> & {
  sessionId?: string;
  sessionOutput?: string;
  output: string;
  diffs: { path: string; before: string; after: string }[];
};

export function outputQuery(id: string, attempt: number) {
  return {
    queryKey: ["run", id, attempt],
    queryFn: async (): Promise<Record<string, Output>> => {
      const run = await request(`/runs/${id}`);
      return run.steps
        ? Object.fromEntries(
            run.steps.map(({ name, sessionId, sessionOutput, output, diffs }: RunStep & Output) => [
              name,
              { runId: run.runId, generation: run.generation, sessionId, sessionOutput, output, diffs },
            ]),
          )
        : { [run.step]: run };
    },
    staleTime: Infinity,
  };
}

export async function appendOutput({
  id,
  step,
  attempt,
  offset,
  text,
}: {
  id: string;
  step: string;
  attempt: number;
  offset: number;
  text: string;
}) {
  const query = outputQuery(id, attempt);
  if (!client.getQueryCache().find(query)?.getObserversCount()) {
    await client.invalidateQueries(query);
    return;
  }
  // A chunk can arrive while the initial or reconnect snapshot is in flight.
  await client.ensureQueryData(query);
  if (client.isFetching(query)) await client.fetchQuery({ ...query, staleTime: 0 });
  const outputs = client.getQueryData<Record<string, Output>>(query.queryKey);
  const current = outputs?.[step];
  if (!text || !current || current.output.length < offset) await client.invalidateQueries(query);
  else if (current.output.length === offset)
    client.setQueryData(query.queryKey, { ...outputs, [step]: { ...current, output: current.output + text } });
}
