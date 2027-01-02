import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, expect, test } from "vitest";
import { withDaemon } from "./daemon.ts";
import { dev } from "./fixture.ts";
import type { Run } from "../shared/index.ts";

test("only the intended live reviewer receives the formatted reply once", () =>
  withDaemon(async ({ adopt, configure, request }) => {
    const { workspace } = adopt();
    const names = ["my-code-review", "code-review"];
    configure({
      dev: {
        ...dev,
        items: [
          ...dev.items,
          { kind: "parallel", steps: names.map((name) => ({ kind: "step", name, prompt: `/${name}` })) },
          { kind: "step", name: "address-review", prompt: "/address-review" },
        ],
      },
    });
    writeFileSync(join(workspace, "dev-reviews"), "");
    for (const name of names) writeFileSync(join(workspace, name), "[]");
    writeFileSync(join(workspace, "finish"), "ask-reviewers");
    const run: Run = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"], workspace }, 201);
    const show = async (): Promise<Run> => (await request("GET", "/tasks"))[0];
    await expect.poll(async () => (await show()).questions, { timeout: 4000 }).toHaveLength(2);
    const { questions, generation } = await show();
    const target = questions?.find((q) => q.step === "code-review");
    const sibling = questions?.find((q) => q.step === "my-code-review");
    assert.isDefined(target);
    assert.isDefined(sibling);
    const reply = { target: "stage\nWait until Friday", checks: ["unit", "web", "Run twice"], note: "Go ahead" };
    const path = (runId: string) => `/answer/${run.id}/${runId}/${target.id}`;
    await request("POST", path(crypto.randomUUID()), reply, 409);
    await request("POST", path(run.runId), reply);
    await request("POST", path(run.runId), reply, 409);
    await expect.poll(async () => (await show()).steps.find((s) => s.name === "code-review")?.status).toBe("done");
    expect((await show()).questions).toEqual([sibling]);
    await request("POST", `/cancel/${run.id}/${run.runId}/${generation}`);
    const { folder } = run;
    assert.isDefined(folder);
    const transcript = (name: string) => readFileSync(join(workspace, folder, name, "TRANSCRIPT.md"), "utf8");
    expect(transcript("code-review").split("## Human\n\n").slice(1)).toEqual([
      "target: Environment\nstage\nWait until Friday\n\nchecks: Tests\nunit, web, Run twice\n\nnote: Notes\nGo ahead\n",
    ]);
    expect(transcript("my-code-review")).not.toContain("## Human");
  }));

test("a plain Question points to its original turn, not subsequent repair output", () =>
  withDaemon(async ({ request, adopt }) => {
    const { workspace } = adopt();
    writeFileSync(join(workspace, "finish"), "broken");
    await request("POST", "/queue", { pipeline: "dev", args: ["app#1"], workspace }, 201);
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
    ).toEqual(["Working now: Which database?"]);
  }));

test("an unmatched native callback stays answerable without borrowing the Step's Session", () =>
  withDaemon(async ({ request, adopt }) => {
    const { workspace } = adopt();
    writeFileSync(join(workspace, "finish"), "foreign-ask");
    const run = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"], workspace }, 201);
    const pending = async () => (await request("GET", "/tasks"))[0].questions?.[0];
    await expect.poll(pending).toBeDefined();
    const first = await pending();
    expect(first.context).toBeUndefined();
    expect(first.step).toBe("implement");
    await request("POST", `/answer/${run.id}/${first.id}`, { reply: "Yes\nin full" });
    await request("POST", `/answer/${run.id}/${first.id}`, { reply: "Duplicate" }, 409);
    await expect.poll(async () => (await pending())?.message).toBe("AgainAgain");
    expect((await pending()).context.uncertainReply).toBe(true);
  }));

test("a plain follow-up in the same ACP turn starts after the native reply", () =>
  withDaemon(async ({ request, adopt }) => {
    const { workspace } = adopt();
    writeFileSync(join(workspace, "finish"), "plain-followup");
    const run = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"], workspace }, 201);
    const pending = async () => (await request("GET", "/tasks"))[0].questions?.[0];
    await expect.poll(pending).toBeDefined();
    const first = await pending();
    await request("POST", `/answer/${run.id}/${first.id}`, { reply: "Yes\nin full" });
    await expect.poll(async () => (await pending())?.message).toBe("AgainAgain");
    const second = await pending();
    expect(second.context.events[second.context.position].plainFrom).toBe(4);
    const detail = await request("GET", `/runs/${run.id}`);
    expect(detail.output).toBe("Working nowUnrelatedAgainAgain");
    expect(detail.steps[0].sessionOutput).toBe("Working nowAgainAgain");
    expect(detail.steps[0].sessionEvents).toMatchObject([
      { kind: "assistant", text: "Working now" },
      { kind: "tool", text: "Inspect" },
      { kind: "assistant", text: "Again" },
      { kind: "assistant", text: "Again" },
    ]);
  }));

test("pending Questions identify the exact exchange across native and file asks", () =>
  withDaemon(async ({ request, adopt }) => {
    const { workspace } = adopt();
    writeFileSync(join(workspace, "finish"), "exchange");
    const run = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"], workspace }, 201);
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
    expect(second.context.position).toBe(5);
    expect(second.context.events).toMatchObject([
      ...first.context.events,
      { kind: "human", text: "Yes\nin full" },
      { kind: "assistant", text: "AgainAgain" },
      { kind: "ask", id: second.id, text: "Next" },
    ]);
    expect(new Set(second.context.events.map(({ id }: { id: string }) => id)).size).toBe(6);
  }));
