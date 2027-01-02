#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

if (import.meta.main) await simulate(process.cwd(), process.argv.slice(2), process.stdin, process.stdout, process.pid);

export async function simulate(cwd, args, input, output, id, signal) {
  const relative =
    (fn) =>
    (file, ...args) =>
      fn(resolve(cwd, file), ...args);
  const existsSync = relative(fs.existsSync);
  const readFileSync = relative(fs.readFileSync);
  const writeFileSync = relative(fs.writeFileSync);
  const unlinkSync = relative(fs.unlinkSync);
  const wait = (ms) => sleep(ms, undefined, { signal });
  assert.deepEqual(args.slice(0, 2), ["--acp", "--stdio"]);
  let sessionId = `copilot-${id}`;
  const send = (body) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
  let promptId, handoff, forms;
  let questions,
    repairs = 0;
  let mcp, lastCall, report, misplaced;
  async function connect(servers) {
    assert.equal(servers.length, 1);
    const [{ name, command, args, env }] = servers;
    assert.equal(name, "factory");
    const config = Object.fromEntries(env.map(({ name, value }) => [name, value]));
    const child = signal
      ? undefined
      : spawn(command, args, {
          env: { ...process.env, ...config },
          stdio: ["pipe", "pipe", "inherit"],
        });
    const reader = child && createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function request(method, params) {
      const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
      let response;
      if (child) {
        child.stdin.write(`${body}\n`);
        response = JSON.parse((await reader.next()).value);
      } else {
        const result = await fetch(config.FACTORY_MCP, {
          method: "POST",
          body,
          signal,
          headers: { authorization: `Bearer ${config.FACTORY_GRANT}` },
        });
        assert.ok(result.ok);
        response = await result.json();
      }
      assert.equal(response.id, id);
      assert.ok(!response.error, JSON.stringify(response.error));
      return response.result;
    }
    await request("initialize", {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "test", version: "1" },
      capabilities: {},
    });
    child?.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const { tools } = await request("tools/list", {});
    assert.equal(tools[0].name, "complete_step");
    assert.ok(tools.every((tool) => tool.description && tool.inputSchema.type === "object"));
    assert.deepEqual(tools[0].inputSchema.required.slice(0, 4), ["status", "produced", "decisions", "openItems"]);
    if (tools[1]) {
      assert.equal(tools[1].name, "request_return");
      assert.deepEqual(tools[1].inputSchema.required.toSorted(), ["evidence", "outcome", "reason", "revision"]);
      assert.ok(tools[1].inputSchema.properties.outcome.oneOf.every((option) => option.const && option.description));
    }
    return { tools, call: (params) => request("tools/call", params) };
  }
  async function finish(id, mode) {
    const status = ["blocked", "failed"].includes(mode) ? mode : "done";
    const file = `outcome-${handoff.split("/").at(-2)}`;
    const outcome = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    if (outcome) unlinkSync(file);
    if (existsSync(`${file}.next`)) fs.renameSync(resolve(cwd, `${file}.next`), resolve(cwd, file));
    const decisions =
      handoff.endsWith("/address-review/HANDOFF.md") ||
      (/\/respond\.\d+\/HANDOFF.md$/.test(handoff) && existsSync("decisions"))
        ? readFileSync("decisions", "utf8")
        : "No changes needed";
    if (mode === "handwritten")
      writeFileSync(
        handoff,
        "---\nstatus: done\nproduced: []\n---\n## Produced\nNone\n## Decisions and why\nFake\n## Open items\nNone\n",
      );
    else if (mode !== "idle") {
      lastCall ??=
        outcome && status === "done"
          ? { name: "request_return", arguments: outcome }
          : { name: "complete_step", arguments: { status, produced: [], decisions, openItems: "None", ...report } };
      if (mode === "truncated") delete lastCall.arguments.decisions;
      if (mode === "empty") lastCall.arguments.produced = [""];
      if (mode === "fenced") lastCall.arguments.decisions = "~~~md\nhidden\n~~~";
      const receipt = await mcp.call(lastCall);
      if (mode === "duplicates") {
        assert.ok(!receipt.isError);
        assert.deepEqual(await mcp.call(lastCall), receipt);
        assert.ok((await mcp.call({ ...lastCall, arguments: { ...lastCall.arguments, status: "failed" } })).isError);
      }
      if (mode === "duplicates" && outcome) {
        assert.ok(
          (
            await mcp.call({
              name: "complete_step",
              arguments: { status: "done", produced: [], decisions, openItems: "None" },
            })
          ).isError,
        );
      }
      if (mode === "duplicates") writeFileSync(`${handoff}.repeated`, lastCall.name);
      if ((existsSync("hold-accepted") || (existsSync("hold-return") && outcome)) && !receipt.isError) {
        writeFileSync("accepted", JSON.stringify(receipt));
        while (existsSync("hold-accepted") || existsSync("hold-return")) await wait(25);
      }
    }
    send({ id, result: { stopReason: "end_turn" } });
  }
  for await (const line of createInterface({ input })) {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") {
      forms = params.clientCapabilities.elicitation?.form;
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: existsSync("resume"),
            sessionCapabilities: existsSync("native-resume") ? { resume: {} } : undefined,
          },
        },
      });
    } else if (method === "session/load" || method === "session/resume") {
      mcp = await connect(params.mcpServers);
      sessionId = params.sessionId;
      send({ id, result: {} });
    } else if (method === "session/new") {
      assert.equal(params.cwd, cwd);
      if (existsSync("other/lib/pin"))
        execFileSync(resolve(process.env.FACTORY_HOME, "workspaces"), ["add", "other/extra"], { cwd });
      if (!existsSync("skip-mcp")) mcp = await connect(params.mcpServers);
      if (existsSync("hold-next")) {
        writeFileSync("starting-next", "");
        while (existsSync("hold-next")) await wait(25);
      }
      if (existsSync("reject")) send({ id, error: { code: -32603, message: "Session refused" } });
      else send({ id, result: { sessionId } });
    } else if (id === "permission") {
      assert.equal(result.content.reply, "Yes");
      writeFileSync("published", "once", { flag: "wx" });
      writeFileSync(misplaced, JSON.stringify(report));
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Publication complete." } },
        },
      });
      send({ id: promptId, result: { stopReason: "end_turn" } });
    } else if (id === "exchange") {
      assert.equal(result.content.reply, "Yes\nin full");
      for (const text of ["Again", "Again"])
        send({
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
        });
      if (readFileSync("finish", "utf8") === "exchange")
        writeFileSync(questions, JSON.stringify({ message: "Next", items: [{ id: "why", prompt: "Reason" }] }));
      await finish(promptId, "idle");
    } else if (id === "ask") {
      assert.deepEqual(result, {
        action: "accept",
        content: {
          target: "stage\nWait until Friday",
          checks: ["unit", "web", "Run twice"],
          note: "Go ahead",
        },
      });
      await finish(promptId);
    } else if (method === "session/prompt") {
      assert.equal(params.sessionId, sessionId);
      const message = params.prompt[0].text;
      if (
        message.startsWith("Repair only the factory MCP") ||
        (message.startsWith("Repair ") && (lastCall || misplaced))
      ) {
        assert.match(message, /Do not repeat any external writes/);
        if (questions) {
          assert.match(message, /QUESTIONS.json/);
          unlinkSync(questions);
        }
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `Repair ${++repairs}` },
            },
          },
        });
        if (misplaced && existsSync("broken-receipt-question")) {
          writeFileSync(handoff.replace("HANDOFF.md", "QUESTIONS.json"), "{");
          await finish(id, "idle");
        } else if (misplaced && repairs === 1 && existsSync("receipt-question")) {
          writeFileSync(
            handoff.replace("HANDOFF.md", "QUESTIONS.json"),
            JSON.stringify({ items: [{ id: "receipt", prompt: "Which receipt?" }] }),
          );
          await finish(id, "idle");
        } else if (misplaced && existsSync("repeat-misplacement")) {
          writeFileSync(misplaced, JSON.stringify(report));
          await finish(id, "idle");
        } else await finish(id, readFileSync("finish", "utf8"));
        continue;
      }
      if (misplaced && message.includes("Which receipt?")) {
        assert.match(message, /Do not repeat any external writes/);
        assert.ok(message.includes(handoff));
        writeFileSync(misplaced, JSON.stringify(report));
        await finish(id, "idle");
        continue;
      }
      if (questions) {
        if (message.includes("QUESTIONS.json")) {
          assert.ok(++repairs <= 2);
          if (readFileSync("finish", "utf8") === "broken") {
            send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Repair ${repairs}` },
                },
              },
            });
          } else
            writeFileSync(
              questions,
              JSON.stringify({
                items: [
                  { id: "db", prompt: "Database", recommended: { answer: "SQLite", reason: "Local only" } },
                  { id: "why", prompt: "Reason" },
                ],
              }),
            );
          await finish(id, "idle");
        } else {
          assert.equal(message, "db: Database\nSQLite\n\nwhy: Reason\nNo server");
          await finish(id);
        }
        continue;
      }
      const contract = message.match(/^Follow (\.factory\/[\w/-]+\/CONTRACT\.md)\.$/m)[1];
      if (existsSync("retry")) assert.ok(message.includes(readFileSync("retry", "utf8")));
      const instructions = readFileSync(contract, "utf8");
      const dir = message.match(/^Output: (\.factory\/[\w/.-]+)$/m)[1];
      handoff = `${dir}/HANDOFF.md`;
      writeFileSync(
        `${handoff}.received`,
        JSON.stringify({ message, instructions, args: args.slice(2), tools: mcp?.tools }),
      );
      if (!mcp) {
        send({ id, result: { stopReason: "end_turn" } });
        continue;
      }
      const chunk = (text) =>
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            },
          },
        });
      const assignment = message.match(/^Step prompt:\n(.+)$/m)?.[1] ?? message.match(/^\/.+$/m)[0];
      if (assignment === "/check" && existsSync("return-file")) {
        const file = readFileSync("return-file", "utf8");
        assert.ok(["DRAFT.json", "FINDINGS.json"].includes(file));
        writeFileSync(`${dir}/${file}`, "[]");
      }
      if (assignment === "/factory-post") writeFileSync(`${process.env.FACTORY_HOME}/posting-session`, "");
      if (existsSync("diff")) {
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "edit",
              title: "Edit",
              kind: "edit",
              content: [{ type: "diff", path: "/app/file", oldText: "old value", newText: "new value" }],
            },
          },
        });
        chunk("```diff\n-old\n+new\n```\n");
      }
      chunk(
        message.includes("status: blocked")
          ? "Read blocked Handoff"
          : assignment === "/implement"
            ? "Working now"
            : assignment,
      );
      while (!existsSync("continue") && !existsSync("finish")) await wait(25);
      if (existsSync("continue")) chunk(", still running");
      while (!existsSync("finish")) await wait(25);
      const mode = existsSync("block-review") && assignment === "/review" ? "blocked" : readFileSync("finish", "utf8");
      if (mode === "hold-next") writeFileSync("hold-next", "");
      if (mode === "exit") {
        if (signal) return;
        process.exit(1);
      }
      if (
        (assignment === "/implement" ||
          assignment.startsWith("Revise only the missing Draft items.") ||
          assignment === "/to-tickets" ||
          assignment === "/draft-review" ||
          assignment === "/factory-pr-respond" ||
          assignment.startsWith("/wayfinder ")) &&
        existsSync("draft")
      )
        writeFileSync(`${dir}/DRAFT.json`, readFileSync("draft"));
      if (/^\/pr(\s|$)/.test(assignment) && existsSync("pr-draft"))
        writeFileSync(`${dir}/DRAFT.json`, readFileSync("pr-draft", "utf8").replace("TASK_ID", contract.split("/")[2]));
      if (mcp.tools[0].inputSchema.properties.fields) {
        const file = `fields-${dir.split("/").at(-1)}`;
        while (!existsSync(file)) await wait(25);
        const fields = readFileSync(file, "utf8");
        if (fields === "exit") return;
        report = { fields: JSON.parse(fields) };
        unlinkSync(file);
      } else if (existsSync("dev-reviews") && ["/my-code-review", "/code-review"].includes(assignment)) {
        const name = assignment.slice(1);
        while (!existsSync(name)) await wait(25);
        writeFileSync(`${dir}/FINDINGS.json`, readFileSync(name));
      } else if (assignment === "/oas-review" || assignment === "/my-code-review")
        writeFileSync(`${dir}/FINDINGS.json`, readFileSync("findings"));
      if (
        assignment === "/factory-post" ||
        ((assignment.startsWith("/pr ") || assignment === "/diagnose") && existsSync("report"))
      ) {
        report = JSON.parse(readFileSync("report", "utf8"));
        if (existsSync("overwrite-prior-handoff"))
          writeFileSync(message.match(/^Read (.+\/implement\/HANDOFF.md)/m)[1], JSON.stringify(report));
        if (existsSync("misplace")) {
          misplaced = message.match(/^Read (.+\/implement\/HANDOFF.md)/m)[1];
          promptId = id;
          send({
            id: "permission",
            method: "elicitation/create",
            params: {
              sessionId,
              mode: "form",
              message: "Permission",
              requestedSchema: { type: "object", properties: {} },
            },
          });
          continue;
        }
        if (report.status === "blocked") writeFileSync(`${dir}/DRAFT.json`, readFileSync("draft"));
        await finish(id);
        continue;
      }
      if (mode === "exchange" || mode === "plain-followup" || mode === "foreign-ask") {
        send({
          method: "session/update",
          params: {
            sessionId: "sibling",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Unrelated" } },
          },
        });
        promptId = id;
        questions = `${dir}/QUESTIONS.json`;
        send({
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "inspect", title: "Inspect" } },
        });
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "tool_call_update", toolCallId: "inspect", status: "completed" },
          },
        });
        send({
          id: "exchange",
          method: "elicitation/create",
          params: {
            sessionId: mode === "foreign-ask" ? "sibling" : sessionId,
            mode: "form",
            message: "Plan release",
            requestedSchema: { type: "object", properties: {} },
          },
        });
        continue;
      }
      if (mode === "conflict") {
        questions = `${dir}/QUESTIONS.json`;
        writeFileSync(questions, "{}");
      }
      if (mode === "file" || mode === "broken") {
        if (mode === "broken") chunk(": Which database?");
        questions = `${dir}/QUESTIONS.json`;
        writeFileSync(questions, "{}");
        await finish(id, "idle");
      } else if (
        mode === "native" ||
        (mode === "ask-reviewers" && ["/my-code-review", "/code-review"].includes(assignment)) ||
        (assignment === "/implement" && existsSync("ask-implement"))
      ) {
        assert.ok(forms);
        promptId = id;
        send({
          id: "ask",
          method: "elicitation/create",
          params: {
            sessionId,
            mode: "form",
            message: "Plan release",
            requestedSchema: {
              type: "object",
              properties: {
                target: {
                  type: "string",
                  title: "Environment",
                  description: "Choose a safe target",
                  default: "stage",
                  oneOf: [
                    { const: "stage", title: "Staging" },
                    { const: "prod", title: "Production" },
                  ],
                },
                checks: { type: "array", title: "Tests", items: { type: "string", enum: ["unit", "web"] } },
                note: { type: "string", title: "Notes" },
              },
            },
          },
        });
      } else await finish(id, mode);
    }
  }
}
