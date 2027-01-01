import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ElicitationSchema,
  type StringPropertySchema,
  type MultiSelectPropertySchema,
  type SessionNotification,
  type McpServer,
} from "@agentclientprotocol/sdk";
import type { Answers, Question } from "@factory/shared";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { postingDir } from "./posts.ts";
import { reviewDir } from "./reviews.ts";
import { bindCompletion, type completionTools } from "./completion.ts";

function items(schema: ElicitationSchema): Question["items"] {
  return Object.entries(schema.properties ?? {}).map(([id, field]) => {
    const single = field as StringPropertySchema;
    const multiSelect = field.type === "array";
    const choices = multiSelect ? (field as MultiSelectPropertySchema).items : undefined;
    const titled = choices && "anyOf" in choices ? (choices.anyOf as StringPropertySchema["oneOf"]) : single.oneOf;
    const values = choices && "enum" in choices ? (choices.enum as string[]) : single.enum;
    const options =
      titled?.map((option) => ({
        id: option.const,
        label: option.title,
        description: option.description ?? undefined,
      })) ?? values?.map((value) => ({ id: value, label: value }));
    const answer = field.default;
    return {
      id,
      prompt: single.title || id,
      context: single.description ?? undefined,
      multiSelect,
      options,
      recommended:
        answer == null || answer === "" || (Array.isArray(answer) && !answer.length)
          ? undefined
          : { answer: Array.isArray(answer) ? answer.map(String) : String(answer) },
    };
  });
}

export async function copilot(
  cwd: string,
  update: (event: SessionNotification) => void,
  signal: AbortSignal,
  tools: ReturnType<typeof completionTools>,
  ask: (message: string, items: Question["items"], sessionId: string | undefined) => Promise<Answers>,
  model?: string,
  resume?: string,
  posting = false,
  reviewSkills = false,
  requireResume = false,
) {
  const args = ["--acp", "--stdio"];
  if (posting) args.push("--add-dir", postingDir);
  if (reviewSkills) args.push("--add-dir", reviewDir);
  if (model) args.push("--model", model);
  const child = spawn("copilot", args, { cwd, stdio: ["pipe", "pipe", "inherit"], signal });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let replaying = false;
  const connection = client()
    .onNotification("session/update", ({ params }) => {
      if (!replaying) update(params);
    })
    .onRequest("elicitation/create", async ({ params }) => {
      if (params.mode !== "form") return { action: "decline" };
      const schema = params.requestedSchema as ElicitationSchema;
      const sessionId = "sessionId" in params && typeof params.sessionId === "string" ? params.sessionId : undefined;
      const content = await ask(params.message, items(schema), sessionId);
      return { action: "accept", content };
    })
    .onRequest("session/request_permission", ({ params }) => {
      const allow = params.options.find((option) => option.kind === "allow_once");
      return allow
        ? { outcome: { outcome: "selected", optionId: allow.optionId } }
        : { outcome: { outcome: "cancelled" } };
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  child.on("error", (error) => connection.close(error));
  child.stdin.on("error", (error) => connection.close(error));
  let binding: Awaited<ReturnType<typeof bindCompletion>> | undefined;
  function close() {
    binding?.close();
    connection.close();
    child.kill();
    const force = setTimeout(() => child.kill("SIGKILL"), 3000);
    return exited.finally(() => clearTimeout(force));
  }
  try {
    const options = { cancellationSignal: AbortSignal.timeout(60000), stopWaitingOnCancel: true };
    const { agentCapabilities } = await connection.agent.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { elicitation: { form: {} } },
      },
      options,
    );
    let sessionId: string | undefined;
    binding = await bindCompletion(tools, signal);
    if (resume && (agentCapabilities?.sessionCapabilities?.resume || agentCapabilities?.loadSession)) {
      try {
        replaying = true;
        const method = agentCapabilities.sessionCapabilities?.resume ? "session/resume" : "session/load";
        await connection.agent.request(method, { sessionId: resume, cwd, mcpServers: [binding.config] }, options);
        sessionId = resume;
      } catch (error) {
        signal.throwIfAborted();
        if (requireResume) throw Error(`Cannot resume Session ${resume}: ${error}`);
        console.warn("Cannot resume drafting Session, starting fresh", error);
        binding.close();
        binding = await bindCompletion(tools, signal);
      } finally {
        replaying = false;
      }
    }
    if (requireResume && !sessionId) throw Error(`Cannot resume Session ${resume}: unsupported by Copilot`);
    const mcpServers: McpServer[] = [binding.config];
    sessionId ??= (await connection.agent.request("session/new", { cwd, mcpServers }, options)).sessionId;
    binding.attach(sessionId);
    const { verify } = binding;
    return {
      sessionId,
      close,
      exited,
      async prompt(text: string) {
        await verify();
        const result = await connection.agent.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text }],
        });
        if (result.stopReason !== "end_turn") throw Error(`Copilot stopped: ${result.stopReason}`);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
