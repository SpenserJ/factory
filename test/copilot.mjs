#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";

assert.deepEqual(process.argv.slice(2, 4), ["--acp", "--stdio"]);
let sessionId = `copilot-${process.pid}`;
const send = (body) => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }));
let promptId, handoff, forms;
let questions,
  repairs = 0;
function finish(id, mode) {
  const status = ["blocked", "failed"].includes(mode) ? mode : "done";
  const file = `outcome-${handoff.split("/").at(-2)}`;
  const outcome = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (outcome) unlinkSync(file);
  if (existsSync(`${file}.next`)) renameSync(`${file}.next`, file);
  const header = `---\nstatus: ${status}\nproduced: []\n${outcome}---\n`;
  const decisions =
    handoff.endsWith("/address-review/HANDOFF.md") ||
    (/\/respond\.\d+\/HANDOFF.md$/.test(handoff) && existsSync("decisions"))
      ? readFileSync("decisions", "utf8")
      : "No changes needed";
  const sections = `## Produced\nNothing\n## Decisions and why\n${decisions}\n## Open items\nNone\n`;
  if (mode !== "idle")
    writeFileSync(
      handoff,
      header +
        (mode === "truncated"
          ? ""
          : mode === "fenced"
            ? `~~~md\n${sections}~~~\n`
            : mode === "empty"
              ? sections.replace("Nothing", "")
              : sections),
    );
  send({ id, result: { stopReason: "end_turn" } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") {
    forms = params.clientCapabilities.elicitation?.form;
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: existsSync("resume") } } });
  } else if (method === "session/load") {
    sessionId = params.sessionId;
    send({ id, result: {} });
  } else if (method === "session/new") {
    assert.equal(params.cwd, process.cwd());
    if (existsSync("other/lib/pin")) execFileSync("workspaces", ["add", "other/extra"]);
    assert.deepEqual(params.mcpServers, []);
    if (existsSync("hold-next")) {
      writeFileSync("starting-next", "");
      while (existsSync("hold-next")) await wait(25);
    }
    if (existsSync("reject")) send({ id, error: { code: -32603, message: "Session refused" } });
    else send({ id, result: { sessionId } });
  } else if (id === "exchange") {
    assert.equal(result.content.reply, "Yes\nin full");
    for (const text of ["Again", "Again"])
      send({
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
      });
    if (readFileSync("finish", "utf8") === "exchange")
      writeFileSync(questions, JSON.stringify({ message: "Next", items: [{ id: "why", prompt: "Reason" }] }));
    finish(promptId, "idle");
  } else if (id === "ask") {
    assert.deepEqual(result, {
      action: "accept",
      content: {
        target: "stage\nWait until Friday",
        checks: ["unit", "web", "Run twice"],
        note: "Go ahead",
      },
    });
    finish(promptId);
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId);
    const message = params.prompt[0].text;
    if (message.startsWith("Repair ") && message.includes("HANDOFF.md")) {
      if (questions) {
        assert.match(message, /not both/);
        unlinkSync(questions);
      } else
        assert.match(
          message,
          /Incomplete Handoff|FINDINGS.json|Missing decisions|duplicate decision|Draft exactly one github-pr|Revise exactly the missing IDs/,
        );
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
      finish(id, readFileSync("finish", "utf8"));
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
        finish(id, "idle");
      } else {
        assert.equal(message, "db: Database\nSQLite\n\nwhy: Reason\nNo server");
        finish(id);
      }
      continue;
    }
    const contract = message.match(/^Follow (\.factory\/[\w/-]+\/CONTRACT\.md)\.$/m)[1];
    if (existsSync("retry")) assert.ok(message.includes(readFileSync("retry", "utf8")));
    const instructions = readFileSync(contract, "utf8");
    const dir = message.match(/^Output: (\.factory\/[\w/.-]+)$/m)[1];
    handoff = `${dir}/HANDOFF.md`;
    writeFileSync(`${handoff}.received`, JSON.stringify({ message, instructions, args: process.argv.slice(4) }));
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
    if (mode === "exit") process.exit(1);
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
    if (existsSync("dev-reviews") && ["/my-code-review", "/code-review"].includes(assignment)) {
      const name = assignment.slice(1);
      while (!existsSync(name)) await wait(25);
      writeFileSync(`${dir}/FINDINGS.json`, readFileSync(name));
    } else if (assignment === "/oas-review" || assignment === "/my-code-review")
      writeFileSync(`${dir}/FINDINGS.json`, readFileSync("findings"));
    if (assignment === "/factory-post" || (assignment.startsWith("/pr ") && existsSync("report"))) {
      const report = JSON.parse(readFileSync("report", "utf8"));
      if (report.status === "blocked") writeFileSync(`${dir}/DRAFT.json`, readFileSync("draft"));
      writeFileSync(
        handoff,
        `---\n${JSON.stringify(report)}\n---\n## Produced\nPosts\n## Decisions and why\nApproved\n## Open items\nNone\n`,
      );
      send({ id, result: { stopReason: "end_turn" } });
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
      finish(id, "idle");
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
    } else finish(id, mode);
  }
}
