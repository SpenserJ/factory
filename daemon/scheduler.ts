import { setTimeout as sleep } from "node:timers/promises";

export class CheckError extends Error {
  constructor(message: string, retryAt = 0) {
    super(message);
    this.retryAt = retryAt;
  }
  retryAt: number;
}

type Schedule = { nextCheck: number; failures: number };

export async function waitUntil(signal: AbortSignal, nextCheck: number) {
  while (nextCheck > Date.now()) await sleep(Math.min(nextCheck - Date.now(), 2147483647), undefined, { signal });
  signal.throwIfAborted();
}

export function backoff(intervalSeconds: number | undefined, failures: number, retryAt = 0) {
  return Math.max(Date.now() + (intervalSeconds ?? 60) * 1000 * 2 ** Math.min(failures, 5), retryAt);
}

// One check per durable snapshot. Saving a pending result schedules its successor.
export async function schedule<T>(
  signal: AbortSignal,
  previous: Schedule | undefined,
  intervalSeconds: number | undefined,
  check: () => Promise<T>,
) {
  const interval = (intervalSeconds ?? 60) * 1000;
  await waitUntil(signal, previous?.nextCheck ?? 0);
  let result: T;
  try {
    result = await check();
  } catch (error) {
    signal.throwIfAborted();
    const failures = (previous?.failures ?? 0) + 1;
    const nextCheck = backoff(intervalSeconds, failures, error instanceof CheckError ? error.retryAt : 0);
    return { failures, nextCheck, error: String(error), result: "error" as const };
  }
  signal.throwIfAborted();
  return { result, failures: 0, nextCheck: Date.now() + interval };
}
