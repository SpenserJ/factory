import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, expect, test } from "vitest";
import { findings, type Run } from "../shared/index.ts";
import { withDaemon } from "./daemon.ts";
import { first, pr, reviewPipeline, second } from "./findings.ts";

test("rejects invalid Findings", () => {
  for (const change of [
    { rank: 4 },
    { location: { path: "file", line: 0 } },
    { draftComment: " " },
    { body: "" },
    { recommendation: { action: "keep" } },
    { id: "F2" },
  ])
    expect(() => findings.parse([{ ...first, ...change }, second])).toThrow();
});

const input = { pipeline: "review", args: [pr] };

function finish(run: Run, items: object[]) {
  writeFileSync(join(run.workspace, "findings"), JSON.stringify(items));
  writeFileSync(join(run.workspace, "finish"), "");
}

test("duplicate Finding IDs fail the Run after exactly two unsuccessful repairs", () =>
  withDaemon(async ({ request }) => {
    const run: Run = await request("POST", "/queue", input, 201);
    finish(run, [first, first]);
    const show = (): Promise<Run> => request("GET", `/runs/${run.id}`);
    await expect
      .poll(show, { timeout: 4000 })
      .toMatchObject({ status: "failed", error: expect.stringContaining("Finding IDs must be unique") });
    const failed = await show();
    assert.isDefined(failed.folder);
    const transcript = readFileSync(join(failed.workspace, failed.folder, failed.step, "TRANSCRIPT.md"), "utf8");
    expect(transcript.match(/Repair \d+/g)).toEqual(["Repair 1", "Repair 2"]);
  }, reviewPipeline("/oas-review")));

test.each([
  { scenario: "clean review", items: [], next: false },
  { scenario: "all Findings dropped", items: [first, second], next: false },
  { scenario: "last Finding dropped before the next Step", items: [first], next: true },
])("$scenario advances without posting", ({ items, next }) =>
  withDaemon(
    async ({ home, request }) => {
      const run: Run = await request("POST", "/queue", input, 201);
      finish(run, items);
      const show = (): Promise<Run> => request("GET", `/runs/${run.id}`);
      const selections = items.map(({ id }) => ({ id, action: "drop" }));
      if (items.length) {
        await expect.poll(show, { timeout: 4000 }).toMatchObject({ status: "gate" });
        const { generation } = await show();
        // A repeated review must not be able to reuse the simulated reviewer's input.
        unlinkSync(join(run.workspace, "findings"));
        const path = `/findings/${run.id}`;
        const choice = { generation, items: selections };
        const result = await request("POST", path, choice, 201);
        expect(result.runId).toBe(run.runId);
        expect(result.steps[0].selections).toEqual(selections);
        expect(await request("POST", path, choice, 409)).toBe("Findings Gate no longer pending");
      }
      await expect.poll(show, { timeout: 4000 }).toMatchObject({ status: "done" });
      const done = await show();
      expect(done.steps.map((step) => [step.name, step.status])).toEqual(
        next
          ? [
              ["inspect", "done"],
              ["next", "done"],
            ]
          : [["inspect", "done"]],
      );
      const review = done.steps[0];
      assert.isDefined(review);
      if (items.length) expect(review.selections).toEqual(selections);
      expect(review.batch).toBeUndefined();
      expect(existsSync(join(done.workspace, review.folder, review.name, "DRAFT.json"))).toBe(false);
      expect(existsSync(join(home, "posting-session"))).toBe(false);
    },
    reviewPipeline("/my-code-review", next ? [{ kind: "step", name: "next", prompt: "/next" }] : []),
  ),
);
