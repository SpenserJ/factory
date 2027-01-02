import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  feedbackPlans,
  fieldShape,
  results,
  returnDetails,
  roundFindings,
  responses,
  type RunStep,
} from "@factory/shared";
import { stringify } from "yaml";
import { z } from "zod";

const nonempty = z.string().min(1).regex(/\S/);
const completion = z.strictObject({
  status: z
    .enum(["done", "blocked", "failed"])
    .describe("Only done advances. Use blocked for human intervention or failed for execution failure."),
  produced: z.array(nonempty).describe("Paths, branches and URLs produced by this assignment. Use [] for none."),
  decisions: nonempty.describe("Decisions and why, in Markdown. Use None if empty."),
  openItems: nonempty.describe("Outstanding concerns or next actions. Use None if empty."),
});
type Submission = z.infer<typeof completion> &
  Partial<z.infer<typeof results>> & {
    prUrl?: string;
    rerun?: boolean;
    plans?: z.infer<typeof feedbackPlans>;
    fields?: Record<string, unknown>;
  };
type Return = z.infer<typeof returnDetails>;
export type Completion = Submission | Return;

export function render(submission: Completion) {
  const {
    decisions,
    openItems,
    plans: _plans,
    ...header
  }: Submission = "outcome" in submission
    ? {
        status: "done" as const,
        produced: [],
        ...submission,
        decisions: submission.reason,
        openItems: `Revision: ${submission.revision}\n\n${submission.evidence}`,
      }
    : submission;
  const produced = header.produced.map((item) => `- ${item}`).join("\n") || "None";
  return `---\n${stringify(header)}---\n## Produced\n${produced}\n## Decisions and why\n${decisions}\n## Open items\n${openItems}\n`;
}

function schema(value: z.ZodType) {
  return z.toJSONSchema(value, { io: "input", target: "draft-7" });
}

export function canReportPrUrl(step: RunStep) {
  return !step.gate && !step.batch && step.reviewRole !== "review";
}

export function completionTools(
  step: RunStep,
  accept: (submission: Completion, checkActive: () => void) => Promise<void>,
  triage?: "ci-failed" | "review-feedback",
  responseIds: string[] = [],
) {
  const posting = step.batch?.phase === "posting";
  const base =
    triage === "ci-failed"
      ? completion.extend({
          rerun: z
            .literal(true)
            .optional()
            .describe("Request a daemon rerun for a likely transient failure. Explain in decisions."),
        })
      : triage
        ? completion.extend({
            plans: feedbackPlans.optional().describe("Required on done: one plan per new feedback ID."),
          })
        : posting
          ? completion.extend(results.shape)
          : !canReportPrUrl(step)
            ? completion
            : completion.extend({
                prUrl: z
                  .url()
                  .optional()
                  .describe("Only for an explicitly authorized PR action. Include the URL in produced too."),
              });
  const shape = fieldShape(step.handoffFields ?? {});
  if (step.reviewRoutes)
    shape.findings = z.array(
      roundFindings.element.extend({
        outcome: z
          .enum(Object.keys(step.reviewRoutes))
          .optional()
          .describe("Omit for advisory feedback. Set only to request changes."),
      }),
    );
  if (responseIds.length) shape.responses = z.array(responses.element.extend({ id: z.enum(responseIds) }));
  const fields = Object.keys(shape).length ? z.strictObject(shape) : undefined;
  const complete = fields
    ? base.extend({ fields: fields.optional().describe("Required on done. Omit on failure or blockage.") })
    : base;
  const tools = [
    {
      name: "complete_step",
      description: `Finish this assignment once Questions are resolved and required files are ready. The factory writes the Handoff. Correct errors without repeating work.${posting ? " Account for every approved ID exactly once in posted (id and URL), missing (confirmed absent) or uncertain. Never repost." : ""}`,
      inputSchema: schema(complete),
    },
  ];
  const routes = step.batch || step.reviewRole === "review" || triage === "review-feedback" ? undefined : step.routes;
  const returnSchema = schema(returnDetails);
  if (routes)
    tools.push({
      name: "request_return",
      description:
        "Finish by requesting changes instead of complete_step. Make one call for the outcome and revision evaluated. Explain what must change and why in reason. One reason can cover several observations in evidence. For multiple reasons or observations, use a Markdown list within the relevant string. Do not combine with publication, Drafts or Findings. Gate files are required only when advancing.",
      inputSchema: {
        ...returnSchema,
        properties: {
          ...returnSchema.properties,
          outcome: {
            type: "string",
            oneOf: Object.entries(routes).map(([value, route]) => ({ const: value, description: route.description })),
          },
        },
      },
    });
  let accepted: unknown;
  let busy = false;
  let error: string | undefined;
  return {
    tools,
    takeError() {
      const message = error;
      error = undefined;
      return message;
    },
    async call(params: { name: string; arguments: unknown }, checkActive: () => void) {
      try {
        checkActive();
        const call = { name: params.name, arguments: params.arguments };
        if (accepted) {
          if (!isDeepStrictEqual(accepted, call)) throw Error("A different submission was already accepted");
        } else {
          if (busy) throw Error("Submission in progress. Retry the same call.");
          busy = true;
          try {
            let submission: Completion;
            if (params.name === "complete_step") {
              submission = complete.parse(params.arguments);
              if (fields && submission.status === "done" && !submission.fields) throw Error("Provide fields on done");
            } else if (routes && params.name === "request_return") {
              submission = returnDetails.parse(params.arguments);
              if (!Object.hasOwn(routes, submission.outcome))
                throw Error(`Undeclared outcome. Choose ${Object.keys(routes).join(", ")}`);
            } else throw Error("Tool not available for this assignment");
            await accept(submission, checkActive);
            accepted = call;
          } finally {
            busy = false;
          }
        }
        return { content: [{ type: "text", text: "Submission accepted. End the turn." }] };
      } catch (cause) {
        error = cause instanceof z.ZodError ? z.prettifyError(cause) : String(cause);
        return { isError: true, content: [{ type: "text", text: error }] };
      }
    },
  };
}

// A fresh endpoint per ACP binding also isolates parallel Steps and reused Session IDs.
export async function bindCompletion(tools: ReturnType<typeof completionTools>, signal: AbortSignal) {
  const grant = randomUUID();
  let session: string | undefined;
  let discovered = false;
  function checkActive() {
    signal.throwIfAborted();
    if (!session) throw Error("Inactive factory Session");
  }
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers.authorization !== `Bearer ${grant}`) return res.writeHead(403).end();
    let id: unknown;
    try {
      const message = JSON.parse(await text(req));
      id = message.id;
      if (id === undefined) return res.writeHead(204).end();
      let result: unknown;
      switch (message.method) {
        case "initialize":
          result = {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "factory", version: "1.0.0" },
          };
          break;
        case "ping":
          result = {};
          break;
        case "tools/list":
          discovered = true;
          server.emit("discovered");
          result = { tools: tools.tools };
          break;
        case "tools/call":
          result = await tools.call(message.params, checkActive);
          break;
        default:
          return res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }));
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (cause) {
      res.end(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code: -32603, message: String(cause) } }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Cannot bind factory MCP");
  return {
    config: {
      name: "factory",
      command: process.execPath,
      args: [fileURLToPath(new URL("./mcp-stdio.mjs", import.meta.url))],
      env: [
        { name: "FACTORY_MCP", value: `http://127.0.0.1:${address.port}` },
        { name: "FACTORY_GRANT", value: grant },
      ],
    },
    attach(id: string) {
      session = id;
    },
    async verify() {
      signal.throwIfAborted();
      if (discovered) return;
      const timeout = AbortSignal.timeout(10000);
      try {
        await once(server, "discovered", { signal: AbortSignal.any([signal, timeout]) });
      } catch (error) {
        signal.throwIfAborted();
        if (!timeout.aborted) throw error;
        throw Error("Factory MCP setup failed: Copilot did not discover completion tools");
      }
    },
    close() {
      session = undefined;
      server.close();
      server.closeAllConnections();
    },
  };
}
