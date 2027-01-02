import { assert, expect, test } from "vitest";
import { bindCompletion, completionTools } from "../daemon/completion.ts";
import { defined } from "../shared/defined.ts";

test("a reused Session cannot submit with its superseded binding", async ({ signal, onTestFinished }) => {
  const accepted: string[] = [];
  async function bind(attempt: string, signal: AbortSignal) {
    const tools = completionTools(
      { name: "check", attempts: [], folder: attempt, log: "", prompt: "", originalPrompt: "", status: "running" },
      async () => {
        accepted.push(attempt);
      },
    );
    const server = await bindCompletion(tools, signal);
    onTestFinished(() => server.close());
    server.attach("same-session");
    const env = Object.fromEntries(server.config.env.map(({ name, value }) => [name, value]));
    return async (args: unknown) => {
      const response = await fetch(defined(env.FACTORY_MCP), {
        method: "POST",
        headers: { authorization: `Bearer ${env.FACTORY_GRANT}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "complete_step", arguments: args },
        }),
      });
      return (await response.json()).result;
    };
  }
  const prior = new AbortController();
  const old = await bind("first", prior.signal);
  prior.abort();
  const current = await bind("second", signal);
  const args = { status: "done", produced: [], decisions: "Verified", openItems: "None" };
  expect((await old(args)).isError).toBe(true);
  const invalid = await current({ ...args, openItems: "" });
  expect(invalid.isError).toBe(true);
  expect(invalid.content[0].text).toMatch(/openItems/);
  expect(accepted).toEqual([]);
  expect((await current(args)).isError).toBeFalsy();
  expect(accepted).toEqual(["second"]);
});

test("a routed Draft revision neither advertises nor accepts returns", async ({ signal }) => {
  const tools = completionTools(
    {
      name: "draft",
      attempts: [],
      folder: "",
      log: "",
      prompt: "",
      originalPrompt: "",
      status: "running",
      routes: { changes: { target: "implement", description: "Fix the implementation" } },
      batch: { phase: "revising", items: [], posted: [] },
    },
    async () => assert.fail("Unexpected submission"),
  );
  expect(tools.tools.map((tool) => tool.name)).toEqual(["complete_step"]);
  const result = await tools.call(
    { name: "request_return", arguments: { outcome: "changes", reason: "Bug", revision: "r1", evidence: "Failure" } },
    () => signal.throwIfAborted(),
  );
  expect(defined(result.content[0]).text).toMatch(/Tool not available/);
});
