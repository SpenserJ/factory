import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Run } from "../shared/index.ts";
import { withDaemon } from "./daemon.ts";
import { dev } from "./fixture.ts";

test("a stale Retry cannot replace a failed attempt and a valid Retry preserves the successful reviewer", () =>
  withDaemon(async ({ adopt, configure, request }) => {
    const { workspace } = adopt();
    const reviewers = ["my-code-review", "code-review"].map((name) => ({ kind: "step", name, prompt: `/${name}` }));
    configure({
      dev: {
        ...dev,
        items: [
          ...dev.items,
          { kind: "parallel", steps: reviewers },
          { kind: "step", name: "address-review", prompt: "/address-review" },
        ],
      },
    });
    writeFileSync(join(workspace, "dev-reviews"), "");
    writeFileSync(join(workspace, "finish"), "");
    writeFileSync(join(workspace, "my-code-review"), "[]");
    writeFileSync(join(workspace, "code-review"), "{}");
    const { id } = await request("POST", "/queue", { pipeline: "dev", args: ["app#1"], workspace }, 201);
    const show = async (): Promise<Run> => (await request("GET", "/tasks"))[0];
    await expect.poll(show, { timeout: 3000 }).toMatchObject({ status: "failed", step: "code-review" });
    const failed = await show();
    const sibling = failed.steps.find((s) => s.name === "my-code-review");
    expect(sibling).toMatchObject({ reviewRole: "review", status: "done", sessionId: expect.any(String) });
    const retry = `/retry/${id}/${failed.runId}/${failed.generation}`;
    await request("POST", retry, undefined, 201);
    await expect.poll(show, { timeout: 3000 }).toMatchObject({ status: "failed" });
    const second = await show();
    expect(second.generation).not.toBe(failed.generation);
    expect(await request("POST", retry, undefined, 409)).toMatch(/attempt changed/i);
    expect((await show()).sessionId).toBe(second.sessionId);
    writeFileSync(join(workspace, "code-review"), "[]");
    writeFileSync(join(workspace, "decisions"), "None");
    await request("POST", `/retry/${id}/${second.runId}/${second.generation}`, undefined, 201);
    await expect.poll(show, { timeout: 3000 }).toMatchObject({ status: "done" });
    const done = await show();
    expect(done.steps.find((s) => s.name === "my-code-review")).toEqual(sibling);
    expect(done.steps.find((s) => s.name === "code-review")?.attempts.map((a) => a.sessionId)).toEqual([
      failed.sessionId,
      second.sessionId,
    ]);
  }));
