import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fixture } from "../fixture.ts";
import { record } from "./record.ts";
import { defined } from "../../shared/defined.ts";

async function dashboard(t: TestContext, name: string) {
  const { cli } = fixture(t);
  const demo = await record(t, name, { width: 1500, height: 1350 });
  const { page } = demo;
  const now = Date.now();
  const run = (id: string, pipeline: string, status: string, step: string, minutes: number) => ({
    id,
    runId: `run-${id}`,
    number: 1,
    pipeline,
    key: { [pipeline === "review" ? "pr" : "issue"]: `example/app#${id}` },
    params: {},
    workspace: `~/workspaces/app-${id}`,
    startingSha: "19b26de8a117",
    generation: 2,
    status,
    step,
    updatedAt: now - minutes * 60000,
    waitingSince: {
      "1:2:Gate:preview": now - minutes * 60000,
      "1:2:Gate:": now - minutes * 60000,
      "1:2:Failure:": now - minutes * 60000,
      where: now - minutes * 60000,
    },
    steps: [
      {
        name: "plan",
        status: "done",
        handoff: "## Produced\nA rollout plan for **export jobs**.",
        prompt: "Plan the release.",
      },
      { name: step, status, prompt: "Check the release conditions." },
    ],
  });
  const question = {
    ...run("405", "ticket", "waiting", "resolve", 42),
    questions: [
      {
        id: "where",
        message: "Where should the draft live?",
        items: [
          {
            id: "Q1",
            prompt: "Storage location",
            recommended: { answer: "Workspace", reason: "Keeps the draft beside the implementation." },
          },
          {
            id: "Q2",
            prompt: "Who should publish it?",
            recommended: { answer: "Posting Step", reason: "Requires approval first." },
          },
        ],
      },
    ],
  };
  const review = run("221", "review", "gate", "draft-review", 18);
  const gate = {
    ...review,
    batch: {
      phase: "preview",
      posted: [],
      items: [
        {
          id: "review",
          include: true,
          commit: "19b26de8a117",
          target: { kind: "github-pr-review", locator: "example/app#221" },
          content: "Please preserve the **idempotency key** when retrying exports.",
          why: "A timeout can leave the first request in flight.",
          review: {
            event: "REQUEST_CHANGES",
            comments: [
              {
                path: "src/export.ts",
                side: "RIGHT",
                line: 12,
                body: "Reuse the original key to avoid duplicate jobs.",
              },
            ],
          },
        },
      ],
    },
  };
  const findings = {
    ...run("209", "review", "gate", "review", 6),
    findings: ["Duplicate export requests", "Unnecessary field rename"].map((title, i) => ({
      id: `F${i + 1}`,
      title,
      category: "Compatibility",
      severity: i ? "Low" : "High",
      location: { path: "src/export.ts", line: i ? 28 : 12, side: "RIGHT" },
      body: i ? "The internal rename has no effect on the public schema." : "Two retries can start independent jobs.",
      draftComment: i ? "Keep the old field name." : "Reuse the original key.",
      recommendation: { action: i ? "drop" : "keep", reason: i ? "No client impact." : "Prevents duplicate jobs." },
    })),
  };
  const tasks: unknown[] = [
    {
      ...run("214", "dev", "gate", "publish", 22),
      hold: { kind: "wait", mergeGate: "Merge", pr: "example/app#214" },
      poll: { readiness: { sha: "19b26de8a117", threads: [], review: "APPROVED", mergeStatus: "CLEAN" } },
    },
    { ...run("318", "dev", "failed", "implement", 8), error: "Test database offline" },
    gate,
    ...(name === "reply" ? [findings] : []),
    question,
    run("420", "ticket", "running", "draft", 12),
    run("411", "dev", "running", "implement", 3),
    { ...run("413", "dev", "wait", "open", 9), hold: { kind: "wait", label: "ci-passing", after: 2 } },
    run("398", "review", "done", "publish", 25),
  ];
  const posts: { path: string; body: unknown }[] = [];
  await page.route("**/tasks", (r) => r.fulfill({ json: tasks }));
  await page.route("**/sources/**", (r) => {
    const id = defined(r.request().url().split("/").at(-1));
    const titles: Record<string, string> = {
      "221": "Retry export jobs safely",
      "405": "Approve the release announcement",
      "209": "Simplify export requests",
      "420": "Document export limits",
      "411": "Paginate billing history",
      "413": "Publish client SDK",
      "398": "Validate report filters",
    };
    return r.fulfill({
      json: r.request().url().includes("/example/app/")
        ? {
            access: "available",
            title: titles[id],
            url: `https://github.com/example/app/${["221", "209", "398"].includes(id) ? "pull" : "issues"}/${id}`,
            description:
              id === "405"
                ? "Choose where to save the announcement and who can publish it."
                : "Preserve request identity across retries.",
          }
        : {
            sources: [
              { role: ["221", "209", "398"].includes(id) ? "Review target" : "Issue", key: `example/app#${id}` },
            ],
          },
    });
  });
  await page.route("**/runs/*", (r) => r.fulfill({ json: { steps: [] } }));
  await page.route("**/review-hunks/**", (r) =>
    r.fulfill({ json: ["@@ -12 +12 @@\n- submit(key)\n+ submit(newKey())"] }),
  );
  await page.route(/\/(answer|gate|findings)\//, (r) => {
    posts.push({ path: new URL(r.request().url()).pathname, body: r.request().postDataJSON() });
    if (r.request().url().includes("/gate/")) tasks.splice(tasks.indexOf(gate), 1, findings);
    if (r.request().url().includes("/answer/"))
      tasks.splice(tasks.indexOf(question), 1, run("405", "ticket", "running", "resolve", 0));
    return r.fulfill({ json: "Recorded" });
  });
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Approve the release announcement").waitFor();
  return { ...demo, posts, tasks, question, cli };
}

test("inspect earlier work and return to the same pending reply", async (t) => {
  const { page, click, shot, posts, tasks, question, cli } = await dashboard(t, "reply");
  const card = page.getByRole("article", { name: "Where should the draft live?" });
  await click(card.getByText("Use recommendation").first());
  const field = card.getByLabel("Who should publish it?");
  await field.fill("Posting Step after approval");
  await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const position = await page.evaluate(() => window.scrollY);
  assert.ok(position > 0);
  await shot("question", false);
  const open = card.getByText("Open Task");
  await open.focus();
  await page.keyboard.press("Enter");
  const modal = page.getByRole("dialog");
  await modal.waitFor();
  assert.ok(
    await modal.evaluate(
      (el) => el.clientWidth >= 1200 && el.clientWidth <= 1300 && el.clientHeight <= innerHeight * 0.9,
    ),
  );
  assert.equal(await modal.getByLabel("Who should publish it?").inputValue(), "Posting Step after approval");
  await shot("open", false);
  assert.ok(await modal.evaluate((el) => el.contains(document.activeElement)));
  for (const key of ["Shift+Tab", "Tab", "Tab"]) {
    await page.keyboard.press(key);
    assert.ok(
      await modal.evaluate(
        (el) => el.contains(document.activeElement) && document.activeElement?.matches(":focus-visible"),
      ),
    );
  }
  await click(modal.getByRole("button", { name: "plan: done" }));
  await modal.getByText("export jobs", { exact: true }).waitFor();
  await shot("task", false);
  await page.keyboard.press("Escape");
  await modal.waitFor({ state: "hidden" });
  assert.ok(await open.evaluate((el) => el === document.activeElement));
  assert.equal(await page.evaluate(() => window.scrollY), position);
  await click(page.getByRole("button", { name: /^Dev ·/ }));
  assert.equal(
    await page
      .getByRole("complementary")
      .getByRole("button", { name: /ticket ·/ })
      .count(),
    0,
  );
  assert.equal(await card.isVisible(), false);
  tasks.push({
    ...question,
    id: "501",
    runId: "other",
    questions: [{ id: "other", message: "Separate request", items: [] }],
  });
  await cli("queue", "--paused", "dev", "app#999");
  await click(page.getByRole("button", { name: /^All · 6/ }));
  assert.equal(await page.evaluate(() => window.scrollY), position);
  assert.equal(await field.inputValue(), "Posting Step after approval");
  await click(card.getByText("Preview reply"));
  assert.equal(
    await card.locator("pre").innerText(),
    "Q1: Storage location\nWorkspace\n\nQ2: Who should publish it?\nPosting Step after approval",
  );
  await Promise.all([page.waitForResponse("**/answer/405/run-405/where"), click(card.getByText("Send reply"))]);
  await card.waitFor({ state: "hidden" });
  await page.getByText("Separate request").waitFor();
  await shot("sent", false);
  assert.deepEqual(posts, [
    { path: "/answer/405/run-405/where", body: { Q1: "Workspace", Q2: "Posting Step after approval" } },
  ]);
});

test("inspect a review and select findings separately from posting", async (t) => {
  const { page, click, shot, posts } = await dashboard(t, "decide");
  await page.getByText("+ submit(newKey())").waitFor();
  const submit = page.getByRole("button", { name: "Submit review: Request changes" });
  assert.equal(await page.locator(".quick").count(), 2);
  for (const row of await page.locator(".quick").all()) {
    const box = await row.boundingBox();
    assert.ok(box && box.height >= 56 && box.height <= 64);
  }
  for (const locator of [submit, page.getByText("Where should the draft live?"), page.getByText("Done · 1")])
    assert.ok(await locator.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight));
  await shot("queue", false);
  await Promise.all([page.waitForResponse("**/gate/221"), click(submit)]);
  const heading = page.getByText("Review Findings");
  await heading.evaluate((el) => el.closest("article")?.scrollIntoView());
  await click(page.getByLabel("Keep", { exact: true }).last());
  await page.getByText(/F1 keep, F2 keep/).waitFor();
  assert.ok(
    await heading.evaluate((el) => {
      const tabs = document.querySelector("main > nav");
      return tabs && el.getBoundingClientRect().top >= tabs.getBoundingClientRect().bottom;
    }),
  );
  await shot("findings", false);
  assert.deepEqual(posts, [
    {
      path: "/gate/221",
      body: {
        action: "approve",
        generation: 2,
        items: [{ id: "review", event: "REQUEST_CHANGES", include: true, note: "" }],
      },
    },
  ]);
  await page.setViewportSize({ width: 375, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});
