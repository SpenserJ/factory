import { existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { restoreRun } from "../shared/records.ts";
import { withDaemon } from "./daemon.ts";

const input = { pipeline: "dev", args: ["app#1"] };

test("simultaneous daemons isolate Tasks and clean up on success and failure", async () => {
  const homes: string[] = [];
  await withDaemon(async (first) => {
    homes.push(first.home);
    const a = await first.request("POST", "/paused", input, 201);
    await expect(
      withDaemon(async (second) => {
        homes.push(second.home);
        expect(await second.request("GET", "/tasks")).toEqual([]);
        const b = await second.request("POST", "/queue", input, 201);
        expect(b.id).not.toBe(a.id);
        expect(await first.request("GET", "/tasks")).toEqual([a]);
        expect(await second.request("GET", "/tasks")).toMatchObject([{ id: b.id, status: "running" }]);
        throw Error("fixture callback failed");
      }),
    ).rejects.toThrow("fixture callback failed");
    expect(await first.request("GET", "/tasks")).toEqual([a]);
  });
  expect(homes.filter(existsSync)).toEqual([]);
});

test.each([
  { scenario: "clean", marker: "finish", keep: false, removal: true },
  { scenario: "adopted", marker: "finish", keep: true, removal: false },
  { scenario: "redirected", marker: "finish", keep: true, removal: false },
  { scenario: "dirty keep", marker: "dirty", keep: true, removal: true },
  { scenario: "dirty delete", marker: "dirty", keep: false, removal: true },
  { scenario: "content", marker: "stray", keep: false, removal: true },
])("archive a done Task: $scenario", ({ scenario, marker, keep, removal }) =>
  withDaemon(async ({ home, adopt, request }) => {
    const workspace = scenario === "adopted" ? adopt().workspace : undefined;
    const run = await request("POST", "/queue", { ...input, workspace }, 201);
    const { id } = run;
    const show = () => request("GET", `/runs/${id}`);
    const archive = (choice: string, status = 200) =>
      request("POST", `/archive/${id}/${run.runId}/${choice}`, undefined, status);
    const removalLog = join(home, "removal");
    const outside = join(home, "outside");
    function retained() {
      const root = scenario === "redirected" ? outside : run.workspace;
      expect(readFileSync(join(root, marker), "utf8")).toBe("local work");
    }

    writeFileSync(join(run.workspace, "finish"), "");
    await expect.poll(async () => (await show()).status).toBe("done");
    writeFileSync(join(run.workspace, marker), "local work");
    if (scenario === "redirected") {
      renameSync(run.workspace, outside);
      symlinkSync(outside, run.workspace);
    }
    await archive("delete", 409);
    retained();
    expect(existsSync(removalLog)).toBe(false);
    await archive("confirm");
    if (scenario !== "clean" && scenario !== "adopted") {
      const refused = await show();
      expect(refused.archived).not.toBe(true);
      expect(await request("GET", "/tasks")).toMatchObject([{ id }]);
      retained();
      const refusal = refused.archiveRefusal;
      if (scenario === "redirected") {
        expect(refusal).toMatchObject({
          canForce: false,
          message: expect.stringMatching(/expected factory Workspace/),
        });
        await archive(`delete/${refusal.id}`, 409);
        retained();
        await archive(`keep/${refusal.id}`);
      } else {
        expect(refusal).toMatchObject({
          canForce: true,
          reason: scenario === "content" ? "undeclared-content" : "dirty-worktree",
        });
        expect(readFileSync(removalLog, "utf8")).not.toContain("--force");
        await archive(`cancel/${refusal.id}`);
        expect((await show()).archiveRefusal).toBeUndefined();
        await archive("confirm");
        const current = (await show()).archiveRefusal;
        const before = readFileSync(removalLog, "utf8");
        await archive(`delete/${refusal.id}`, 409);
        expect(readFileSync(removalLog, "utf8")).toBe(before);
        retained();
        expect((await show()).archiveRefusal).toEqual(current);
        await archive(`${keep ? "keep" : "delete"}/${current.id}`);
      }
    }
    expect(existsSync(run.workspace)).toBe(keep);
    if (keep) retained();
    expect(existsSync(removalLog)).toBe(removal);
    expect(await request("GET", "/tasks")).toEqual([]);
    expect((await show()).archived).toBe(true);
    const saved = restoreRun(readFileSync(join(home, "runs", `${run.runId}.json`), "utf8"));
    expect(saved).toMatchObject({ id, archived: true });
    expect(saved?.archiveRefusal).toBeUndefined();
    const fresh = await request("POST", "/paused", input, 201);
    expect(fresh.id).not.toBe(id);
    expect(fresh.number).toBe(1);
  }),
);

test("active, re-queued and superseded Runs reject confirmation without removal", () =>
  withDaemon(async ({ home, request }) => {
    const { id, runId, workspace } = await request("POST", "/queue", input, 201);
    const show = () => request("GET", `/runs/${id}`);
    const marker = join(workspace, "local");
    writeFileSync(marker, "local work");
    async function rejected() {
      await request("POST", `/archive/${id}/${runId}/confirm`, undefined, 409);
      expect(readFileSync(marker, "utf8")).toBe("local work");
      expect(existsSync(join(home, "removal"))).toBe(false);
      expect((await show()).archived).not.toBe(true);
    }
    expect((await show()).status).toBe("running");
    await rejected();
    writeFileSync(join(workspace, "finish"), "");
    await expect.poll(async () => (await show()).status).toBe("done");
    expect(await request("POST", "/paused", input, 201)).toMatchObject({ id, number: 2 });
    await rejected();
    const next = await request("POST", `/start/${id}`, {}, 201);
    expect(next.runId).not.toBe(runId);
    await expect.poll(async () => (await show()).status).toBe("done");
    await rejected();
  }));
