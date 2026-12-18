import type { RunStep } from "@factory/shared"
import { client, request } from "./client.ts"

export function outputQuery(id: string, attempt: number) {
  return {
    queryKey: ["run", id, attempt],
    queryFn: async (): Promise<Record<string, string>> => {
      const run = await request(`/runs/${id}`)
      return run.steps ? Object.fromEntries(run.steps.map((s: RunStep & { output: string }) => [s.name, s.output]))
        : { [run.step]: run.output }
    },
    staleTime: Infinity,
  }
}

export async function appendOutput({ id, step, attempt, offset, text }: {
  id: string, step: string, attempt: number, offset: number, text: string
}) {
  const query = outputQuery(id, attempt)
  // A chunk can arrive while the initial or reconnect snapshot is in flight.
  await client.ensureQueryData(query)
  if (client.isFetching(query)) await client.fetchQuery({ ...query, staleTime: 0 })
  const outputs = client.getQueryData<Record<string, string>>(query.queryKey)
  const output = outputs?.[step] ?? ""
  if (output.length === offset) client.setQueryData(query.queryKey, { ...outputs, [step]: output + text })
  else if (output.length < offset) await client.invalidateQueries(query)
}
