import { QueryClient } from "@tanstack/react-query";

export const client = new QueryClient();
export const queryKey = ["tasks"];
export const refresh = () => client.invalidateQueries({ queryKey });

export async function request(path: string, method = "GET", body?: unknown, signal?: AbortSignal) {
  const response = await fetch(path, { method, body: JSON.stringify(body), signal });
  if (response.status === 401) throw Error("Session expired. Run factory open again.");
  if (!response.ok) throw Error(await response.json());
  return response.json();
}
