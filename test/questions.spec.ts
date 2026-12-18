import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { withDaemon } from "./daemon.ts";

test("a plain Question points to its original turn, not subsequent repair output", () =>
  withDaemon(async ({ request }) => {
    const run = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"] }, 201);
    writeFileSync(join(run.workspace, "finish"), "broken");
    const pending = async () => (await request("GET", "/tasks"))[0].questions?.[0];
    await expect.poll(pending).toBeDefined();
    const question = await pending();
    expect(question.context.events[question.context.position]).toMatchObject({
      kind: "ask",
      id: question.id,
      text: "Working now: Which database?",
      plainFrom: 0,
    });
    expect(
      question.context.events.slice(0, question.context.position).map((event: { text: string }) => event.text),
    ).toEqual(["Working now", ": Which database?"]);
  }));

test("an unmatched native callback stays answerable without borrowing the Step's Session", () =>
  withDaemon(async ({ request }) => {
    const run = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"] }, 201);
    writeFileSync(join(run.workspace, "finish"), "foreign-ask");
    const pending = async () => (await request("GET", "/tasks"))[0].questions?.[0];
    await expect.poll(pending).toBeDefined();
    const first = await pending();
    expect(first.context).toBeUndefined();
    await request("POST", `/answer/${run.id}/${first.id}`, { reply: "Yes\nin full" });
    await request("POST", `/answer/${run.id}/${first.id}`, { reply: "Duplicate" }, 409);
    await expect.poll(async () => (await pending())?.message).toBe("Working nowAgainAgain");
    expect((await pending()).context.events.map((event: { kind: string }) => event.kind)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "assistant",
      "ask",
    ]);
  }));

test("a plain follow-up in the same ACP turn starts after the native reply", () =>
  withDaemon(async ({ request }) => {
    const run = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"] }, 201);
    writeFileSync(join(run.workspace, "finish"), "plain-followup");
    const pending = async () => (await request("GET", "/tasks"))[0].questions?.[0];
    await expect.poll(pending).toBeDefined();
    const first = await pending();
    await request("POST", `/answer/${run.id}/${first.id}`, { reply: "Yes\nin full" });
    await expect.poll(async () => (await pending())?.context.position).toBe(6);
    const second = await pending();
    expect(second.message).toBe("AgainAgain");
    expect(second.context.events[6].plainFrom).toBe(4);
    expect((await request("GET", `/runs/${run.id}`)).output).toBe("Working nowAgainAgain");
  }));

test("pending Questions identify the exact exchange across native and file asks", () =>
  withDaemon(async ({ request }) => {
    const run = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"] }, 201);
    writeFileSync(join(run.workspace, "finish"), "exchange");
    const pending = async () => (await request("GET", "/tasks"))[0].questions?.[0];
    await expect.poll(pending).toBeDefined();
    const first = await pending();
    const detail = await request("GET", `/runs/${run.id}`);
    expect(first.context).toMatchObject({
      runId: run.runId,
      generation: run.generation,
      step: "implement",
      sessionId: detail.steps[0].sessionId,
      position: 2,
      events: [
        { kind: "assistant", text: "Working now" },
        { kind: "tool", text: "Inspect" },
        { kind: "ask", id: first.id, text: "Plan release" },
      ],
    });
    await request("POST", `/answer/${run.id}/${first.id}`, { reply: "Yes\nin full" });
    await expect.poll(async () => (await pending())?.message).toBe("Next");
    const second = await pending();
    expect(second.context.position).toBe(6);
    expect(second.context.events).toMatchObject([
      ...first.context.events,
      { kind: "human", text: "Yes\nin full" },
      { kind: "assistant", text: "Again" },
      { kind: "assistant", text: "Again" },
      { kind: "ask", id: second.id, text: "Next" },
    ]);
    expect(new Set(second.context.events.map(({ id }: { id: string }) => id)).size).toBe(7);
  }));
