import assert from "node:assert/strict";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Run } from "../shared/index.ts";
import { dev, fixture } from "./fixture.ts";
import { defined } from "../shared/defined.ts";

const finding = {
  id: "F1",
  severity: "High",
  rank: 1,
  category: "Logic",
  title: "Missing check",
  location: { surface: "Queue" },
  body: "Allows duplicates",
  recommendation: { action: "keep", reason: "Correctness" },
};

async function setup(t: TestContext, mode = "") {
  const { read, adopt, configure, cli, request } = fixture(t);
  const { workspace, sha } = adopt();
  const put = (file: string, value = "") => {
    // The mock reviewer treats file existence as the signal to read it.
    const path = join(workspace, file);
    writeFileSync(`${path}.tmp`, value);
    renameSync(`${path}.tmp`, path);
  };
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
  put("dev-reviews");
  put("finish", mode);
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  async function until(ready: (r: Run) => boolean) {
    for (let i = 0; i < 30; i++) {
      const run: Run = await read("show", id);
      if (ready(run)) return run;
      await wait(40);
    }
    assert.fail("Run did not reach expected state");
  }
  return { put, until, cli, id, sha, request };
}

test("restart replaces both review Sessions and never runs address-review with missing reviews", async (t) => {
  const { put, until, request, id } = await setup(t);
  const live = await until((r) => r.steps.filter((s) => s.status === "running").length === 2);
  const move = (destination: string) =>
    request("POST", `/recover/${id}`, {
      action: "move",
      runId: live.runId,
      updatedAt: live.updatedAt,
      destination,
      mode: "fresh",
      note: "focus on edits",
      bypass: false,
    });
  await assert.rejects(move("address-review"), /Both reviews/);
  await move("my-code-review");
  const next = await until(
    (r) => r.steps.filter((s) => s.status === "running" && s.attempts.length === 1).length === 2,
  );
  for (const s of next.steps.slice(1, 3)) {
    assert.notEqual(s.sessionId, defined(s.attempts[0]).sessionId);
    assert.match(s.prompt, /focus on edits/);
    assert.doesNotMatch(s.prompt, /HANDOFF.md|TRANSCRIPT.md/);
  }
  put("decisions", "None");
  put("my-code-review", "[]");
  put("code-review", "[]");
  await until((r) => r.status === "done");
});

test("restart keeps the accepted review and requires Retry for its interrupted sibling", async (t) => {
  const { put, until, cli, id, request } = await setup(t, "ask-reviewers");
  put("my-code-review", "[]");
  put("code-review", "[]");
  const live = await until((r) => r.questions?.length === 2);
  const question = defined(live.questions?.find((q) => q.step === "code-review"));
  put("hold-accepted");
  await request("POST", `/answer/${id}/${live.runId}/${question.id}`, {
    target: "stage\nWait until Friday",
    checks: ["unit", "web", "Run twice"],
    note: "Go ahead",
  });
  await until((r) => !!r.steps[2]?.accepted && r.steps[1]?.status === "waiting");
  await cli("stop");
  unlinkSync(join(live.workspace, "hold-accepted"));
  const failed = await until((r) => r.status === "failed");
  assert.match(defined(failed.error), /Daemon restarted during Step/);
  assert.equal(failed.steps[2]?.status, "done");
  assert.equal(failed.steps[1]?.sessionId, live.steps[1]?.sessionId);
  put("finish");
  put("decisions", "None");
  await cli("retry", id);
  const done = await until((r) => r.status === "done");
  assert.equal(done.steps[1]?.attempts[0]?.sessionId, live.steps[1]?.sessionId);
  assert.equal(done.steps[2]?.sessionId, live.steps[2]?.sessionId);
});

test("independent reviews overlap, join and require a decision for each reviewer's F1", async (t) => {
  const { put, until, cli, id, sha } = await setup(t);
  const live = await until((r) => r.steps.filter((s) => s.status === "running").length === 2);
  const pair = live.steps.slice(1, 3);
  assert.notEqual(defined(pair[0]).sessionId, defined(pair[1]).sessionId);
  for (const s of pair) {
    assert.ok(s.prompt.includes(sha) && s.prompt.includes(live.inputs.brief));
    assert.doesNotMatch(s.prompt, /HANDOFF\.md|TRANSCRIPT\.md/);
  }
  put("code-review", JSON.stringify([finding]));
  const partial = await until((r) => r.steps[2]?.status === "done");
  assert.equal(partial.steps[3]?.status, "pending");
  const accept = "- my-code-review:F1 accept: Added the missing guard.";
  put("decisions", accept);
  put("my-code-review", JSON.stringify([finding]));
  const failed = await until((r) => r.status === "failed");
  assert.match(defined(failed.error), /Missing decisions: code-review:F1/);
  put("decisions", `${accept}\n- code-review:F1 reject: Duplicate of the other report.`);
  await cli("retry", id);
  const done = await until((r) => r.status === "done");
  const address = defined(done.steps[3]);
  assert.ok(address.prompt.includes("/implement/HANDOFF.md"));
  for (const s of pair) {
    assert.ok(address.prompt.includes(`/${s.name}/HANDOFF.md`));
    assert.ok(address.prompt.includes(`/${s.name}/FINDINGS.json`));
  }
  assert.match(defined(address.handoff), /reject: Duplicate/);
});

test("cancelling the pair stops both Sessions without launching address-review", async (t) => {
  const { until, cli, id } = await setup(t);
  await until((r) => r.steps.filter((s) => s.status === "running").length === 2);
  await cli("cancel", id);
  const cancelled = await until((r) => r.status === "cancelled");
  assert.deepEqual(
    cancelled.steps.map((s) => s.status),
    ["done", "cancelled", "cancelled", "pending"],
  );
});

test("bad Findings exhaust repairs, wait for the sibling and retry only the failed reviewer after restart", async (t) => {
  const { put, until, cli, id } = await setup(t);
  put("my-code-review", JSON.stringify([finding, finding]));
  const partial = await until((r) => r.steps[1]?.status === "failed");
  assert.equal(partial.status, "running");
  put("code-review", "[]");
  const failed = await until((r) => r.status === "failed");
  assert.equal(failed.steps[3]?.sessionId, undefined);
  assert.match(readFileSync(failed.log, "utf8"), /Repair 1.*Repair 2/s);
  await cli("stop");
  put("my-code-review", "[]");
  put("decisions", "None");
  await cli("retry", id);
  const done = await until((r) => r.status === "done");
  assert.equal(done.steps[2]?.sessionId, failed.steps[2]?.sessionId);
  assert.equal(done.steps[1]?.attempts[0]?.sessionId, failed.sessionId);
  assert.ok(done.steps[3]?.prompt.includes(`${done.steps[1]?.folder}/my-code-review/FINDINGS.json`));
});
