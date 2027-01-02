import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "vitest";
import { setTimeout as wait } from "node:timers/promises";
import type { Run } from "../shared/index.ts";
import { prepareReview } from "../daemon/reviews.ts";
import { dev, fixture } from "./fixture.ts";
import { defined } from "../shared/defined.ts";
import { waitFor } from "./wait-for.ts";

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

const blocker = { ...finding, outcome: "changes" };
async function round(t: TestContext, returnLimit = 2) {
  const { read, adopt, configure, cli, env, request } = fixture(t);
  const { workspace, sha } = adopt();
  const cwd = join(workspace, "example/app");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const submit = (name: string, fields: object) => {
    const path = join(workspace, `fields-${name}`);
    writeFileSync(`${path}.tmp`, JSON.stringify(fields));
    renameSync(`${path}.tmp`, path);
  };
  configure({
    dev: {
      ...dev,
      items: [
        { kind: "step", name: "plan", prompt: "/plan" },
        ...dev.items,
        {
          kind: "parallel",
          returnLimit,
          routes: {
            changes: { target: "implement", description: "Private implementation instructions" },
            scope: { target: "plan", description: "Private planning instructions" },
          },
          steps: [
            { kind: "step", name: "my-code-review", prompt: "/my-code-review" },
            { kind: "step", name: "code-review", prompt: "/code-review", onRevisit: "fresh" },
          ],
        },
      ],
    },
  });
  writeFileSync(join(workspace, "finish"), "");
  writeFileSync(join(workspace, "resume"), "");
  const { id } = JSON.parse((await cli("queue", "dev", "app#1", "--workspace", workspace)).stdout);
  async function until(ready: (r: Run) => boolean) {
    return waitFor(
      async () => {
        const run: Run = await read("show", id);
        assert.ok(ready(run), `${run.step}: ${run.status} ${run.error ?? ""}`);
        return run;
      },
      { timeout: 10000 },
    );
  }
  const respond = (step: string, reviewer: string, reason: string, action = "accept") =>
    submit(step, { responses: [{ id: `${reviewer}:F1`, action, reason }] });
  return { id, cli, until, git, sha, submit, respond, cwd, workspace, request };
}

test("one return carries work to both owners, then each reviewer sees only its delta and response", async (t) => {
  const { until, submit, respond, git, sha, cwd } = await round(t);
  submit("code-review", { findings: [{ ...blocker, title: "Peer scope", outcome: "scope" }] });
  const partial = await until((r) => r.steps[3]?.status === "done");
  assert.equal(partial.routing?.returns.length, 0);
  submit("my-code-review", { findings: [blocker] });
  const plan = await until((r) => r.steps[0]?.status === "running" && !!r.steps[0].visit);
  assert.match(defined(plan.steps[0]).prompt, /Peer scope/);
  assert.doesNotMatch(defined(plan.steps[0]).prompt, /Missing check/);
  respond("plan", "code-review", "Scope rationale", "reject");
  const implement = await until((r) => r.steps[1]?.status === "running" && !!r.steps[1].visit);
  assert.match(defined(implement.steps[1]).prompt, /Missing check/);
  writeFileSync(join(cwd, "fix"), "corrected");
  git("add", "fix");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "correct");
  const head = git("rev-parse", "HEAD");
  respond("implement", "my-code-review", "Guard added");
  submit("my-code-review", { findings: [finding] });
  submit("code-review", { findings: [] });
  const result = await until((r) => r.status === "done");
  assert.equal(result.routing?.returns.length, 1);
  assert.equal(result.routing?.bySource["parallel.3"]?.remaining, 1);
  const left = defined(result.steps[2]),
    right = defined(result.steps[3]);
  for (const s of [left, right]) {
    assert.match(s.prompt, /Instead of a walkthrough or questions about individual findings/);
    assert.ok(s.prompt.includes(`git diff ${sha} ${head}`));
    assert.doesNotMatch(s.prompt, /Private|HANDOFF.md|TRANSCRIPT.md/);
    assert.equal(s.reviewSha, head);
    assert.equal(s.attempts[0]?.reviewSha, sha);
  }
  assert.equal(left.sessionId, left.attempts[0]?.sessionId);
  assert.notEqual(right.sessionId, right.attempts[0]?.sessionId);
  assert.match(left.prompt, /Guard added/);
  assert.doesNotMatch(left.prompt, /Peer scope|Scope rationale/);
  assert.match(right.prompt, /Scope rationale/);
  assert.doesNotMatch(right.prompt, /Guard added|Missing check/);
});

test.for(["crash", "restart", "accepted"])("routed review interruption: %s charges one return", async (mode, t) => {
  const { until, submit, cli, id, workspace } = await round(t);
  submit("my-code-review", { findings: [blocker] });
  const partial = await until((r) => r.steps[2]?.status === "done" && r.steps[3]?.status === "running");
  const hold = join(workspace, "hold-accepted");
  if (mode === "accepted") {
    writeFileSync(hold, "");
    submit("code-review", { findings: [] });
    await until((r) => !!r.steps[3]?.accepted);
  }
  if (mode === "crash") writeFileSync(join(workspace, "fields-code-review"), "exit");
  else await cli("stop");
  if (mode === "accepted") unlinkSync(hold);
  else {
    const failed = await until((r) => r.status === "failed");
    assert.equal(failed.routing?.returns.length, 0);
    assert.match(defined(failed.error), mode === "crash" ? /Copilot Session failed/ : /Daemon restarted/);
    submit("code-review", { findings: [] });
    await cli("retry", id);
  }
  const returned = await until((r) => r.step === "implement" && !!r.visit);
  assert.equal(returned.steps[2]?.attempts.length, 1);
  assert.equal(returned.steps[3]?.attempts.length, mode === "accepted" ? 1 : 2);
  assert.equal(returned.steps[2]?.attempts[0]?.sessionId, partial.steps[2]?.sessionId);
  assert.equal(returned.routing?.returns.length, 1);
  assert.equal(returned.routing?.bySource["parallel.3"]?.remaining, 1);
});

test("an extra visit shares guidance with both assigned owners but not reviewers", async (t) => {
  const { until, submit, respond, request, id } = await round(t, 1);
  submit("my-code-review", { findings: [blocker] });
  submit("code-review", { findings: [{ ...blocker, outcome: "scope" }] });
  respond("plan", "code-review", "Dispute scope", "reject");
  respond("implement", "my-code-review", "Dispute change", "reject");
  await until((r) => r.steps[2]?.status === "running" && !!r.steps[2].visit);
  submit("my-code-review", { findings: [blocker] });
  submit("code-review", { findings: [{ ...blocker, outcome: "scope" }] });
  const blocked = await until((r) => r.status === "blocked");
  await request("POST", `/recover/${id}`, {
    action: "extra",
    runId: blocked.runId,
    updatedAt: blocked.updatedAt,
    note: "Use cents",
  });
  respond("plan", "code-review", "Revised scope");
  respond("implement", "my-code-review", "Revised change");
  submit("my-code-review", { findings: [] });
  submit("code-review", { findings: [] });
  const done = await until((r) => r.status === "done");
  for (const owner of done.steps.slice(0, 2)) assert.match(owner.prompt, /Human guidance: "Use cents"/);
  for (const reviewer of done.steps.slice(2)) assert.doesNotMatch(reviewer.prompt, /Use cents/);
});

test("a failed sibling survives restart without routing; unchanged dispute reruns only the blocker", async (t) => {
  const { until, submit, respond, cli, id } = await round(t);
  submit("my-code-review", { findings: [blocker] });
  submit("code-review", { findings: [{ ...finding, outcome: "undeclared" }] });
  const failed = await until((r) => r.status === "failed");
  assert.equal(failed.routing?.returns.length, 0);
  await cli("stop");
  submit("code-review", { findings: [{ ...finding, title: "Advice" }] });
  await cli("retry", id);
  await until((r) => r.step === "implement" && !!r.visit);
  respond("implement", "my-code-review", "Already guarded", "reject");
  const dispute = await until((r) => r.steps[2]?.status === "running" && r.steps[2]?.visit !== undefined);
  assert.match(defined(dispute.steps[2]).prompt, /Already guarded/);
  assert.doesNotMatch(defined(dispute.steps[2]).prompt, /Advice/);
  submit("my-code-review", { findings: [] });
  const result = await until((r) => r.status === "done");
  assert.equal(result.routing?.returns.length, 1);
  assert.equal(result.steps[3]?.visit?.continuity, "reused");
  assert.equal(result.steps[3]?.attempts.length, 2);
});

test("an unavailable baseline falls back to full review for both reviewers", async (t) => {
  const { until, submit, respond, git, sha, cwd } = await round(t);
  submit("my-code-review", { findings: [blocker] });
  submit("code-review", { findings: [] });
  await until((r) => r.step === "implement" && !!r.visit);
  git("switch", "-q", "--orphan", "replacement");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "replacement");
  const object = join(cwd, ".git/objects", sha.slice(0, 2), sha.slice(2));
  renameSync(object, join(cwd, ".git/unavailable"));
  respond("implement", "my-code-review", "Replaced");
  submit("my-code-review", { findings: [] });
  submit("code-review", { findings: [] });
  const result = await until((r) => r.status === "done");
  for (const s of result.steps.slice(2)) assert.match(s.prompt, /Review the full current diff/);
});

test("a failed Git launch requires full review unless the run was cancelled", async (t) => {
  const { until, submit, cwd } = await round(t);
  submit("my-code-review", { findings: [blocker] });
  submit("code-review", { findings: [] });
  const run = await until((r) => r.step === "implement" && !!r.visit);
  const reviewer = defined(run.steps[2]);
  const kickoff = { ...run, brief: run.inputs.brief, attachmentRoot: join(cwd, "missing") };
  const step = { ...reviewer, status: "pending" as const, reviewSha: run.startingSha, prompt: "" };
  await prepareReview(step, run.steps, kickoff, new AbortController().signal);
  assert.match(step.prompt, /Review the full current diff/);
  await assert.rejects(prepareReview(step, run.steps, kickoff, AbortSignal.abort()), { name: "AbortError" });
});

test("a dirty correction cannot borrow the cleared reviewer's unchanged HEAD", async (t) => {
  const { until, submit, respond, cwd } = await round(t);
  submit("my-code-review", { findings: [blocker] });
  submit("code-review", { findings: [] });
  await until((r) => r.steps[1]?.status === "running" && !!r.steps[1].visit);
  writeFileSync(join(cwd, "uncommitted"), "pending fix");
  respond("implement", "my-code-review", "Added guard");
  const failed = await until((r) => r.status === "failed");
  assert.match(defined(failed.error), /clean checkout/);
  assert.equal(failed.routing?.returns.length, 1);
});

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
