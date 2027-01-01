import { createInterface } from "node:readline";

// Copilot owns this process. The daemon owns the grant and all assignment state.
for await (const line of createInterface({ input: process.stdin })) {
  const response = await fetch(process.env.FACTORY_MCP, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.FACTORY_GRANT}` },
    body: line,
  });
  if (!response.ok) throw Error(`Factory MCP unavailable: ${response.status}`);
  if (response.status !== 204) console.log(await response.text());
}
