// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { client, refresh } from "./client.ts";
import { Tasks } from "./tasks.tsx";
import { defined } from "@factory/shared";

afterEach(() => {
  cleanup();
  history.replaceState(null, "");
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const at = (minute: number) => Date.UTC(2026, 0, 1, 10, minute);
const review = {
  id: "review",
  runId: "run1",
  generation: 0,
  number: 1,
  pipeline: "review",
  key: { pr: "app#1" },
  params: {},
  startingSha: "abc",
  step: "reviewers",
  status: "waiting",
  questions: [
    { id: "later", message: "Second reviewer", items: [] },
    {
      id: "first",
      message: "First reviewer",
      items: [
        { id: "a", prompt: "A" },
        { id: "b", prompt: "B" },
      ],
    },
  ],
  waitingSince: { first: at(0), later: at(5) },
};
const dev = {
  ...review,
  id: "dev",
  runId: "run2",
  pipeline: "dev",
  key: { issue: "lib#2" },
  questions: [{ id: "middle", message: "Implementation", items: [] }],
  waitingSince: { middle: at(3) },
};

async function queue(
  tasks: unknown[],
  source: (path: string) => unknown = () => ({ sources: [] }),
  respond?: (body?: string) => Response,
  detail: unknown = { steps: [] },
) {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  vi.spyOn(Date, "now").mockReturnValue(at(15));
  vi.stubGlobal("scrollTo", vi.fn());
  const alerts = new EventTarget();
  let events: { onmessage?: (event: MessageEvent) => void };
  vi.stubGlobal(
    "EventSource",
    class {
      onmessage?: (event: MessageEvent) => void;
      constructor() {
        events = this;
      }
      addEventListener = alerts.addEventListener.bind(alerts);
      close() {}
    },
  );
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts.push(path);
      if (respond) return respond(init.body?.toString());
    }
    if (path.startsWith("/sources/")) {
      const result = await source(path);
      return result instanceof Response ? result : Response.json(result);
    }
    return Response.json(path === "/tasks" ? tasks : detail);
  });
  render(
    <QueryClientProvider client={client}>
      <Tasks />
    </QueryClientProvider>,
  );
  await screen.findAllByRole("article");
  return {
    user: userEvent.setup(),
    posts,
    alerts,
    emit: (data: object) => events.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })),
  };
}

const implement = { name: "implement", status: "running", sessionId: "copilot-1", prompt: "/implement", attempts: [] };
const running = { ...dev, step: "implement", status: "running", generation: 1, steps: [implement], questions: [] };

test("a background Task asking a Question keeps the inspector and selected tab mounted", async () => {
  const tasks: unknown[] = [running];
  const { user } = await queue(tasks);
  await user.click(screen.getByText("Run 1: running"));
  const dialog = screen.getByRole("dialog");
  const input = within(dialog).getByRole("button", { name: "Input" });
  await user.click(input);
  tasks[0] = {
    ...running,
    status: "waiting",
    questions: [{ id: "middle", message: "Plan release", items: [{ id: "target", prompt: "Environment" }] }],
  };
  await refresh();
  const question = await within(dialog).findByRole("button", { name: "Question" });
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute("aria-pressed")).toBe("true");
  await user.click(question);
  await user.type(within(dialog).getByLabelText("Environment"), "Friday");
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByLabelText("Environment")).toHaveProperty("value", "Friday");
});

test("Task flow shows each Step's inputs, status and separate output", async () => {
  const reviewStep = { name: "review", status: "pending", prompt: "/review example/app#6", model: "sonnet" };
  const run = { ...running, steps: [implement, reviewStep], inputs: { brief: "Fix example/app#6" } };
  const tasks: unknown[] = [run];
  const { user } = await queue(tasks, undefined, undefined, {
    ...run,
    steps: [{ ...implement, output: "Working now" }],
  });
  await user.click(screen.getByText("Run 1: running"));
  const dialog = within(screen.getByRole("dialog"));
  await user.click(dialog.getByRole("button", { name: "implement: running" }));
  await user.click(await dialog.findByRole("button", { name: "Session output" }));
  expect(dialog.getByText("Working now")).toBeDefined();
  const input = dialog.getByRole("button", { name: "Input" });
  await user.click(input);
  tasks[0] = {
    ...run,
    status: "done",
    step: "review",
    steps: [
      { ...implement, status: "done" },
      { ...reviewStep, status: "done", contract: "Read implement/HANDOFF.md and implement/TRANSCRIPT.md" },
    ],
  };
  await refresh();
  await dialog.findByText("Run 1: done");
  expect(document.activeElement).toBe(input);
  expect(dialog.getByRole("button", { name: "implement: done", pressed: true })).toBeDefined();
  await user.click(dialog.getByRole("button", { name: "review: done" }));
  await user.click(dialog.getByRole("button", { name: "Input" }));
  const pane = within(defined(dialog.getByRole("navigation", { name: "Step details" }).closest("section")));
  for (const value of [
    "Fix example/app#6",
    "sonnet",
    /implement\/HANDOFF.md/,
    /implement\/TRANSCRIPT.md/,
    reviewStep.prompt,
  ])
    expect(pane.getByText(value)).toBeDefined();
  expect(dialog.queryByText("Working now")).toBeNull();
  expect(dialog.queryByRole("button", { name: "Session output" })).toBeNull();
});

test("Task detail previews a move during a Question and hides recovery after success", async () => {
  const next = { name: "review", status: "pending", attempts: [] };
  const run = {
    ...running,
    status: "waiting",
    questions: dev.questions,
    pulls: [],
    updatedAt: at(4),
    remainingHolds: [],
    steps: [{ ...implement, status: "waiting" }, next],
  };
  const tasks: unknown[] = [run];
  const submit = vi.fn((_body?: string) => {
    tasks[0] = {
      ...run,
      status: "done",
      step: "review",
      questions: [],
      steps: [
        { ...implement, status: "skipped" },
        { ...next, status: "done" },
      ],
    };
    return Response.json({});
  });
  const { user, posts } = await queue(tasks, undefined, submit);
  const button = (name: string) => screen.getByRole("button", { name });
  await user.click(button("Open Task"));
  await user.click(button("Restart Step"));
  expect(screen.getByText(/Previous Sessions: copilot-1/)).toBeDefined();
  await user.selectOptions(screen.getByRole("combobox", { name: "Session" }), "resume");
  expect(screen.getByText(/context may be outdated/)).toBeDefined();
  await user.click(button("Move to Step"));
  expect(screen.getByText(/Skip: implement/)).toBeDefined();
  await user.type(screen.getByLabelText("Optional instructions"), "Check local edits");
  await user.click(button("Confirm move"));
  await screen.findByText("Run 1: done");
  expect(posts).toEqual(["/recover/dev"]);
  expect(JSON.parse(defined(submit.mock.calls[0]?.[0]))).toEqual({
    runId: run.runId,
    updatedAt: run.updatedAt,
    action: "move",
    destination: "review",
    mode: "fresh",
    note: "Check local edits",
    bypass: false,
  });
  await user.click(screen.getByText("Run 1: done"));
  expect(button("implement: skipped")).toBeDefined();
  expect(button("review: done")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Restart Step" })).toBeNull();
});

test("fresh reply-only approval hides only the matching PR and feedback ID halt", async () => {
  const pr = "example/app#12";
  const item = { id: "comment:1", requests: [], replyHalt: "Verify the PR is open." };
  await queue([
    {
      ...running,
      status: "gate",
      hold: { kind: "wait", label: "merged", pr },
      routing: {
        feedback: [
          { pr, items: [item, { ...item, id: "comment:2" }] },
          { pr: "example/app#13", items: [item] },
        ],
      },
      batch: {
        replies: true,
        phase: "preview",
        posted: [],
        items: [
          {
            id: item.id,
            include: true,
            target: { kind: "github-pr-comment", locator: pr },
            content: "No change needed.",
            why: "Disagree",
          },
        ],
      },
    },
  ]);
  expect(await screen.findByLabelText("Reply Markdown for comment:1")).toBeDefined();
  expect(screen.queryByText(/Reply not sent for comment:1 on example\/app#12/)).toBeNull();
  expect(screen.getByText(/Reply not sent for comment:2 on example\/app#12/)).toBeDefined();
  expect(screen.getByText(/Reply not sent for comment:1 on example\/app#13/)).toBeDefined();
});

test("an exhausted Step offers one extra visit and shows the other Step's remaining returns", async () => {
  const pending = {
    source: "monitor",
    destination: "check",
    revision: "r2",
    reason: "missing assertion",
    evidence: "check totals",
  };
  const run = {
    ...running,
    status: "blocked",
    step: "monitor",
    updatedAt: at(4),
    pulls: [],
    remainingHolds: [],
    routing: {
      pending,
      bySource: { check: { limit: 3, remaining: 2 }, monitor: { limit: 1, remaining: 0 } },
      feedback: [
        {
          source: "wait.4.review-feedback",
          pr: "example/app#12",
          revision: "r2",
          reason: "No changes requested",
          items: [
            {
              id: "inline:7",
              state: "ready-for-response",
              decision: "Disagree",
              responsePlan: "Explain the invariant",
              requests: [],
            },
          ],
        },
      ],
      events: [
        {
          pr: "example/app#12",
          event: "ci-failed",
          ids: ["abc:test"],
          disposition: "rerun",
          reason: "Runner disconnected",
        },
      ],
      returns: [{ ...pending, guidance: "use cents" }],
    },
    steps: [
      { ...implement, name: "check", status: "done", visit: { returnNumber: 1, continuity: "resume" } },
      { ...implement, name: "monitor", status: "blocked" },
      { name: "later", status: "pending", attempts: [] },
    ],
  };
  const submit = vi.fn((_body?: string) => Response.json({}));
  const { user, posts } = await queue([run], undefined, submit, run);
  await user.click(screen.getByText("Run 1: blocked"));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/Return limit reached for monitor: 0 automatic/)).toBeDefined();
  const history = within(dialog.getByRole("region", { name: "Visit history" }));
  expect(history.queryByText("later")).toBeNull();
  expect(history.getByText(/ci-failed.*abc:test.*rerun.*Runner disconnected/)).toBeDefined();
  await user.click(history.getByText(/No changes requested/));
  expect(history.getByText("inline:7")).toBeDefined();
  expect(history.getByText(/ready for response.*Disagree.*Explain the invariant/)).toBeDefined();
  await user.click(history.getByText("check"));
  expect(history.getByText("check: 2 of 3 automatic returns left")).toBeDefined();
  expect(history.getByText(/Return 1 from monitor at r2: missing assertion.*check totals use cents/)).toBeDefined();
  await user.type(dialog.getByLabelText("Optional guidance"), "retry");
  await user.click(dialog.getByRole("button", { name: "Allow one extra visit" }));
  expect(posts).toEqual(["/recover/dev"]);
  expect(JSON.parse(defined(submit.mock.calls[0]?.[0]))).toEqual({
    action: "extra",
    runId: run.runId,
    updatedAt: run.updatedAt,
    note: "retry",
  });
});

test("Cancel Run leaves one Task with read-only history after re-queue", async () => {
  const cancelled = { ...running, status: "cancelled" };
  const tasks: unknown[] = [running];
  const { user, posts } = await queue(tasks, undefined, () => {
    tasks[0] = cancelled;
    return Response.json({});
  });
  await user.click(screen.getByText("Run 1: running"));
  await user.click(screen.getByRole("button", { name: "Cancel Run" }));
  await within(screen.getByRole("dialog")).findByText("Run 1: cancelled");
  expect(posts).toEqual(["/cancel/dev/run2/1"]);
  tasks[0] = { ...running, number: 2, runId: "replacement", history: [cancelled] };
  await refresh();
  await user.click(await screen.findByText("Run 2: running"));
  await user.click(screen.getByText("Run 1: cancelled"));
  expect(screen.getAllByRole("article", { hidden: true })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Cancel Run" })).toHaveLength(1);
});

test("Stop Step sends the displayed generation and surfaces a stale attempt", async () => {
  const { user, posts } = await queue([running], undefined, () =>
    Response.json("Step attempt changed", { status: 409 }),
  );
  await user.click(screen.getByText("Run 1: running"));
  await user.click(screen.getByRole("button", { name: "Stop Step" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Step attempt changed");
  expect(posts).toEqual(["/stop-step/dev/run2/1"]);
});

test("fresh Session output is separate from failed and blocked attempts", async () => {
  const attempts = [
    { log: "one", status: "failed", error: "Step stopped" },
    { log: "two", status: "blocked", handoff: "Needs approval" },
  ];
  const step = { ...implement, status: "done", attempts, output: "Read blocked Handoff" };
  const task = { ...running, status: "done", steps: [step] };
  const { user } = await queue([task], undefined, undefined, task);
  await user.click(screen.getByText("Run 1: done"));
  await user.click(await screen.findByRole("button", { name: "Session output" }));
  expect(screen.getByText("Read blocked Handoff")).toBeDefined();
  for (const [label, text] of [
    ["Attempt 1: failed", "Step stopped"],
    ["Attempt 2: blocked", "Needs approval"],
  ] as const) {
    const summary = screen.getByText(label);
    await user.click(summary);
    expect(summary.closest("details")?.textContent).toContain(text);
  }
});

test("pending and skipped PRs do not turn an accepted Task into a partial failure", async () => {
  const second = { id: "second", selection: 2, result: "pending" };
  const activation = {
    id: "batch",
    trigger: "next",
    rule: { source: { pipeline: "dev" }, repo: "other/lib", target: { pipeline: "review" }, take: 2 },
    result: "pending",
    items: [{ id: "first", selection: 1, task: review.id, result: "accepted" }, second],
  };
  const { user } = await queue([review], undefined, undefined, {
    triggers: { next: activation.rule },
    schedules: {},
    errors: [],
    activations: [activation],
  });
  await user.click(screen.getByText("Triggers and Activations"));
  const summary = await screen.findByText(/pending · 1\/2 accepted/);
  expect(summary.textContent).toContain("next · pending · 1/2 accepted");
  second.result = "skipped";
  activation.result = "accepted";
  await refresh();
  await waitFor(() => expect(summary.textContent).toContain("next · accepted · 1/2 accepted"));
});

test("a scheduled partial batch shows local schedule time and retries by Activation ID", async () => {
  const timeZone = "Asia/Kathmandu";
  const rule = {
    source: { cron: "* * * * *", timeZone },
    repo: "other/lib",
    target: { pipeline: "review" },
    take: 2,
  };
  const activation = {
    id: "batch",
    trigger: "morning",
    rule,
    scheduledAt: at(0),
    result: "failed",
    items: [
      { id: "one", selection: 1, task: review.id, result: "accepted" },
      { id: "two", selection: 2, result: "failed", error: "Rejected PR" },
    ],
  };
  const { user, posts } = await queue([review], undefined, undefined, {
    triggers: { morning: rule },
    schedules: { morning: { timeZone, nextCheck: at(1) } },
    errors: [],
    activations: [activation],
  });
  await user.click(screen.getByText("Triggers and Activations"));
  await user.click(await screen.findByText(/failed · partial success/));
  expect(screen.getByText(new Date(at(1)).toLocaleString(undefined, { timeZone }))).toHaveProperty(
    "dateTime",
    new Date(at(1)).toISOString(),
  );
  expect(screen.getByText(new Date(at(0)).toLocaleString())).toHaveProperty("dateTime", new Date(at(0)).toISOString());
  expect(screen.getByText("Rejected PR")).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Retry failed work" }));
  expect(posts).toEqual(["/triggers/batch/retry"]);
  await user.click(screen.getByRole("link", { name: /Task .*review/ }));
  await waitFor(() => expect(document.activeElement?.id).toBe("task-review"));
});

test("a waiting search exposes its poll deadline and cancels only that Activation", async () => {
  const rule = {
    source: { pipeline: "dev" },
    repo: "other/lib",
    target: { pipeline: "review" },
    selection: "wait-for-one",
  };
  const { user, posts } = await queue([review], undefined, undefined, {
    triggers: { next: rule },
    schedules: {},
    errors: [],
    activations: [
      {
        id: "search",
        trigger: "next",
        rule,
        sourceRun: "run1",
        result: "pending",
        poll: { result: "empty", failures: 0, nextCheck: at(5) },
      },
    ],
  });
  await user.click(screen.getByText("Triggers and Activations"));
  await user.click(await screen.findByText(/pending search/));
  expect(screen.getByText(/Waiting · last result: empty/)).toBeDefined();
  expect(screen.getByText(new Date(at(5)).toLocaleString())).toHaveProperty("dateTime", new Date(at(5)).toISOString());
  await user.click(screen.getByRole("button", { name: "Cancel Activation" }));
  expect(posts).toEqual(["/triggers/search/cancel"]);
});

test("disabled Triggers resolve uncertain Claims by item and report a stale release", async () => {
  const rule = {
    source: { pipeline: "dev" },
    enabled: false,
    repo: "example/app",
    target: { pipeline: "dev", issue: "issue" },
  };
  const items = ["one", "two"].map((id, i) => ({
    id,
    selection: i + 1,
    result: "failed",
    claim: { state: "uncertain", login: "me" },
    task: "",
  }));
  const { user, posts } = await queue(
    [review],
    undefined,
    () => {
      if (posts.length === 1) defined(items[0]).claim.state = "rejected";
      if (posts.length === 2) defined(items[1]).claim.state = "verified";
      if (posts.length === 3) {
        defined(items[1]).task = "accepted";
        return Response.json("Claim unavailable", { status: 409 });
      }
      return Response.json({});
    },
    {
      triggers: { next: rule },
      schedules: {},
      errors: [],
      activations: [{ id: "batch", trigger: "next", rule, result: "cancelled", items }],
    },
  );
  await user.click(screen.getByText("Triggers and Activations"));
  await user.click(await screen.findByText(/cancelled .*uncertain ownership/));
  await user.click(defined(screen.getAllByRole("button", { name: "Reject ownership" })[0]));
  await screen.findByText("Claim: rejected (me)");
  await user.click(screen.getByRole("button", { name: "Confirm ownership" }));
  await user.click(await screen.findByRole("button", { name: "Release Claim" }));
  await screen.findByText("Claim unavailable");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Release Claim" })).toBeNull());
  expect(posts).toEqual(["/triggers/one/reject", "/triggers/two/confirm", "/triggers/two/release"]);
});
const failure = {
  ...dev,
  questions: [],
  generation: 7,
  status: "failed",
  step: "code-review",
  error: "Invalid Findings",
  steps: [
    { name: "implement", status: "done" },
    { name: "my-code-review", reviewRole: "review", status: "done" },
    { name: "code-review", reviewRole: "review", status: "failed", error: "Invalid Findings" },
    { name: "address-review", reviewRole: "address", status: "pending" },
  ],
  remainingHolds: [{ kind: "gate" }, { kind: "wait" }],
};

test("Full path groups only verified reviews and retains only unchanged Step attempts", async () => {
  const run = {
    ...failure,
    steps: failure.steps.map((step) => ({ ...step, sessionId: step.name, attempts: [] as object[] })),
  };
  const tasks = [
    run,
    {
      ...review,
      questions: [],
      status: "running",
      steps: [
        { name: "a", status: "done" },
        { name: "b", status: "done" },
      ],
    },
  ];
  const { user } = await queue(tasks);
  const button = (name: string | RegExp) => screen.getByRole("button", { name });
  expect(screen.queryByRole("list", { name: "Pipeline" })).toBeNull();
  expect(screen.getAllByRole("button", { name: "Full path" })).toHaveLength(1);
  await user.click(button("Context"));
  await user.click(defined(screen.getAllByRole("button", { name: "Full path" })[0]));
  const path = () => within(defined(screen.getAllByRole("list", { name: "Pipeline" })[0]));
  expect(path().getByText("Parallel reviews")).toBeDefined();
  await user.click(button("code-review: failed"));
  await user.click(button("my-code-review: done"));
  await user.click(button("Open Task"));
  expect(path().getByRole("button", { name: "code-review: failed", pressed: true })).toBeDefined();
  await user.click(button("Back to queue"));
  await user.click(button(/^Review ·/));
  await user.click(button("Full path"));
  expect(path().queryByText("Parallel reviews")).toBeNull();
  await user.click(button("Earlier decisions"));
  expect(screen.getByText("No recorded decisions")).toBeDefined();
  await user.click(button(/^All ·/));
  expect(path().getByText("code-review")).toBeDefined();
  run.generation++;
  defined(run.steps[2]).attempts.push({ status: "failed" });
  await refresh();
  await waitFor(() => expect(path().queryByText("code-review")).toBeNull());
  expect(path().getByText("my-code-review")).toBeDefined();
  run.runId = "replacement";
  await refresh();
  await waitFor(() => expect(screen.queryByRole("button", { name: "my-code-review: done" })).toBeNull());
});

test("an unknown path exposes only the recorded current Step", async () => {
  const { user } = await queue([dev]);
  await user.click(screen.getByRole("button", { name: "Full path" }));
  const path = within(screen.getByRole("list", { name: "Pipeline" }));
  expect(path.queryByText("Parallel reviews")).toBeNull();
  await user.click(path.getByRole("button", { name: "reviewers: waiting" }));
  expect(await path.findByText("Session output unavailable")).toBeDefined();
});

test("Earlier decisions opens the matching Step with formatted evidence and exact source", async () => {
  const handoff =
    "---\nstatus: done\nproduced: []\n---\n## Produced\n[Change](https://example.org)\n## Decisions and why\n**Keep** `x`\n\n![](https://example.org/demo.png) [file](web/x.ts)\n\n|Choice|\n|---|\n|First|\n\n```ts\n## Open items\n  x < y\n```\n## Open items\n- Check again";
  const { user } = await queue([
    {
      ...dev,
      step: "review",
      steps: [
        { name: "prepare", status: "done", handoff },
        { name: "missing", status: "skipped" },
        { name: "review", status: "waiting", handoff },
      ],
    },
  ]);
  expect(screen.queryByText("Keep")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Earlier decisions" }));
  expect(screen.queryByRole("link", { name: "review" })).toBeNull();
  expect(screen.getByRole("cell", { name: "First" })).toBeDefined();
  expect(screen.getByRole("link", { name: "https://example.org/demo.png" }).getAttribute("target")).toBe("_blank");
  expect(screen.getByText("web/x.ts")).toBeDefined();
  expect(screen.getAllByRole("strong").map((text) => text.textContent)).toContain("Keep");
  expect(screen.getByText(/x < y/).textContent).toContain("## Open items\n  x < y");
  expect(screen.queryByText("Check again")).toBeNull();
  await user.click(screen.getByRole("link", { name: "prepare" }));
  const step = within(screen.getByRole("region", { name: "prepare" }));
  expect(step.getByText("Keep")).toBeDefined();
  await user.click(step.getByRole("button", { name: "Full Handoff" }));
  expect(step.getByRole("link", { name: "Change" }).getAttribute("href")).toBe("https://example.org");
  expect(step.getByRole("link", { name: "Change" }).getAttribute("target")).toBe("_blank");
  expect(step.getByText("Check again")).toBeDefined();
  await user.click(step.getByText("Source text"));
  expect(step.getByText((_, el) => el?.textContent === handoff)).toBeDefined();
  await user.click(screen.getByRole("button", { name: "missing: skipped" }));
  expect(within(screen.getByRole("region", { name: "missing" })).queryByText("Full Handoff")).toBeNull();
});

test("Session output preserves event order, hides tools and rejects mismatched evidence", async () => {
  const steps = [
    { name: "inspect", status: "done", sessionId: "a", log: "inspect.log" },
    { name: "check", status: "running", sessionId: "b" },
  ];
  const run = { ...dev, generation: 3, steps };
  const detail = {
    ...run,
    steps: steps.map((step) => ({
      ...step,
      sessionId: "a",
      output: "Unfiltered",
      diffs: [],
      sessionEvents: [
        { id: "1", kind: "assistant", text: "Before" },
        { id: "2", kind: "tool", text: "Read files" },
        { id: "3", kind: "assistant", text: "After" },
      ],
    })),
  };
  const { user } = await queue([run], undefined, undefined, detail);
  const click = (name: string) => user.click(screen.getByRole("button", { name }));
  await click("Full path");
  await click("check: running");
  await click("inspect: done");
  await user.click(await screen.findByRole("button", { name: "Session output" }));
  expect(within(screen.getByRole("region", { name: "check" })).getByText("Session output unavailable")).toBeDefined();
  expect(screen.queryByText("Read files")).toBeNull();
  await click("Tool activity");
  expect(screen.getByRole("region", { name: "Session output" }).textContent).toMatch(/Before.*Read files.*After/);
  expect(screen.queryByText("Unfiltered")).toBeNull();
  await click("Open Task");
  await click("inspect: done");
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("After")).toBeDefined();
  expect(dialog.getByText("Read files")).toBeDefined();
  await click("Back to queue");
  const next = Promise.withResolvers<Response>();
  const fetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((path, init) =>
    path === "/runs/dev" ? next.promise : fetch(path, init),
  );
  detail.generation = ++run.generation;
  defined(detail.steps[0]?.sessionEvents[2]).text = "Updated";
  defined(run.steps[1]).status = "done";
  await refresh();
  await screen.findByRole("button", { name: "check: done" });
  expect(screen.getByText("Read files")).toBeDefined();
  next.resolve(Response.json(detail));
  expect(await screen.findByText("Updated")).toBeDefined();
  expect(screen.getByText("Read files")).toBeDefined();
});

test("live tool calls at the same text offset append once without reloading the Run", async () => {
  const step = { name: "inspect", status: "running", sessionId: "a" };
  const run = { ...dev, generation: 3, step: step.name, steps: [step] };
  const { user, emit } = await queue([run], undefined, undefined, {
    ...run,
    steps: [{ ...step, output: "", diffs: [], sessionEvents: [] }],
  });
  await user.click(screen.getByRole("button", { name: "Full path" }));
  await user.click(screen.getByRole("button", { name: "inspect: running" }));
  await screen.findByText("Session output unavailable");
  const requests = vi.spyOn(globalThis, "fetch");
  const chunk = { id: run.id, runId: run.runId, sessionId: "a", step: step.name, attempt: 3, offset: 0, text: "" };
  emit({ ...chunk, position: 0, tool: "Read" });
  emit({ ...chunk, position: 0, tool: "Read" });
  emit({ ...chunk, position: 1, tool: "Write" });
  await user.click(await screen.findByRole("button", { name: "Session output" }));
  await user.click(screen.getByRole("button", { name: "Tool activity" }));
  expect(screen.getByText("Read")).toBeDefined();
  expect(screen.getByText("Write")).toBeDefined();
  expect(requests).not.toHaveBeenCalled();
});

test("shows Retry scope and the review pair in Context and Task", async () => {
  const { user, posts } = await queue([failure, { ...review, status: "running", questions: [] }], undefined, () =>
    Response.json("Step attempt changed. Refresh and try again.", { status: 409 }),
  );
  function progress() {
    const summary = within(screen.getByRole("region", { name: "Step progress" }));
    expect(summary.getByText("2 of 4 Steps completed")).toBeDefined();
    expect(summary.queryByText("done: implement")).toBeNull();
    expect(summary.getByText("Parallel reviews")).toBeDefined();
    expect(summary.getByText("done: my-code-review")).toBeDefined();
    expect(summary.getByText("failed: code-review")).toBeDefined();
    expect(summary.getByText("Invalid Findings")).toBeDefined();
    expect(screen.getByText("Retry starts a fresh Session for code-review only.")).toBeDefined();
  }
  expect(screen.queryByText("Retry starts a fresh Session for code-review only.")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Context" }));
  progress();
  await user.click(screen.getByRole("button", { name: "Open Task" }));
  progress();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("Step attempt changed. Refresh and try again.");
  expect(posts).toEqual(["/retry/dev/run2/7"]);
  progress();
});

test("keeps the review pair in place without listing unrelated finished Steps", async () => {
  const { user } = await queue([
    {
      ...failure,
      status: "running",
      step: "address-review",
      error: undefined,
      steps: [
        { name: "plan", status: "skipped" },
        { name: "draft.post", status: "done" },
        { name: "respond.1", status: "cancelled" },
        { name: "left", reviewRole: "review", status: "done" },
        { name: "right", reviewRole: "review", status: "done" },
        { name: "address-review", status: "running" },
      ],
    },
  ]);
  await user.click(screen.getByText("Run 1: running"));
  const progress = screen.getByRole("region", { name: "Step progress" });
  expect(progress.textContent).toMatch(
    /3 of 6 Steps completed.*Parallel reviews.*done: left.*done: right.*running: address-review/,
  );
  expect(progress.textContent).not.toMatch(/plan|draft\.post|respond\.1/);
});

test("keeps concurrent statuses and branch errors separate without guessing topology or error ownership", async () => {
  const { user } = await queue([
    {
      ...failure,
      status: "running",
      step: "lint",
      steps: [
        { name: "lint", status: "running" },
        { name: "test", status: "waiting" },
        { name: "one", status: "failed", error: "Missing report" },
        { name: "two", status: "failed", handoff: "Could not compile" },
      ],
    },
    { ...review, status: "failed", questions: [], error: "Closed", hold: { intervention: "wait" } },
  ]);
  await user.click(screen.getByRole("button", { name: "Context" }));
  const unknown = screen.getByRole("region", { name: "Step progress" });
  expect(unknown?.textContent).toContain("Run: Closed");
  expect(unknown?.textContent).not.toMatch(/Steps completed|Parallel reviews/);
  expect(screen.getByText("Retry checks the PR again.")).toBeDefined();
  expect(screen.queryByText("Parallel reviews")).toBeNull();
  await user.click(screen.getByText("Run 1: running"));
  const active = screen.getByRole("region", { name: "Step progress" });
  expect(active?.textContent).toContain("running: lint");
  expect(active?.textContent).toContain("waiting: test");
  expect(active.textContent).toMatch(/failed: one.*Missing report/);
  expect(active.textContent).toMatch(/failed: two.*Could not compile/);
  expect(active?.textContent).toContain("Run: Invalid Findings");
});

test("a failed review shows its Findings validation error", async () => {
  const error = "Finding IDs must be unique";
  await queue([{ ...failure, error, steps: [{ name: failure.step, status: "failed", error }] }]);
  expect(screen.getByText(error)).toBeDefined();
});

test("a failed Session shows its cause without announcing the collapsed row as an alert", async () => {
  const handoff =
    "---\nstatus: failed\nproduced: []\n---\n## Produced\nReport\n## Decisions and why\nStopped\n## Open items\nMissing approval\nMore context";
  const steps = [{ name: "code-review", status: "failed", handoff }];
  const { user } = await queue([{ ...failure, error: undefined, handoff, steps }]);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Missing approval")).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Context" }));
  expect(within(screen.getByRole("region", { name: "Step progress" })).getByText("Missing approval")).toBeDefined();
  expect(screen.getByText(/More context/).textContent).toBe(handoff);
});

test("Retry does not promise a new Session when all posts are already confirmed", async () => {
  const batch = { phase: "retry", items: [{ id: "issue", include: true }], posted: [{ id: "issue" }] };
  const { user } = await queue([{ ...dev, questions: [], status: "failed", step: "split.post", batch }]);
  await user.click(screen.getByRole("button", { name: "Context" }));
  expect(screen.getByText("Retry verifies the recorded posts without a new Session.")).toBeDefined();
  expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
});

const blockedReview = {
  name: "my-code-review",
  reviewRole: "review",
  status: "blocked",
  handoff: "Report\n## Open items\nGrant access",
};

test("Retry exposes the sibling blocker it will clear", async () => {
  const { user } = await queue([{ ...failure, steps: [blockedReview, failure.steps[2]] }]);
  expect(screen.getByRole("button", { name: "Retry both reviews" })).toBeDefined();
  expect(screen.queryByRole("region", { name: "Blocker" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Context" }));
  const blocker = screen.getByRole("region", { name: "Blocker" });
  expect(blocker.textContent).toMatch(/my-code-review.*Grant access/);
  expect(screen.getByText(/Retry clears the blocker and starts fresh Sessions for both reviewers/)).toBeDefined();
});

test("Clear identifies both blocked reviewers even when one has no details", async () => {
  const other = { ...blockedReview, name: "code-review", handoff: "---\nstatus: blocked\nproduced: []\n---\n" };
  const { user, posts } = await queue(
    [{ ...failure, step: blockedReview.name, status: "blocked", error: undefined, steps: [blockedReview, other] }],
    undefined,
    () => Response.json("Run changed", { status: 409 }),
  );
  const blocker = screen.getByRole("region", { name: "Blocker" });
  expect(blocker.textContent).toMatch(/my-code-review.*Grant access.*code-review.*Blocker details unavailable/);
  expect(screen.getByText(/Clear starts fresh Sessions for both reviewers/)).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Open Task" }));
  await user.click(screen.getByRole("button", { name: "Clear" }));
  await screen.findByText("Run changed");
  expect(posts).toEqual(["/clear/dev/run2/7"]);
});

test.each(["Nothing", "- None.", "N/A", "None at this time"])(
  "ignores %s as a blocker or failure summary",
  async (item) => {
    const body = `## Open items\n${item}\n## Decisions and why\nNeeds access`;
    const step = { name: "code-review", handoff: `---\nstatus: blocked\nproduced: []\n---\n${body}` };
    await queue([
      { ...failure, error: undefined, status: "blocked", steps: [{ ...step, status: "blocked" }] },
      { ...failure, id: "failed", error: undefined, steps: [{ ...step, status: "failed" }] },
    ]);
    expect(screen.getByRole("region", { name: "Blocker" }).textContent).toBe(body);
    expect(screen.getByText("Needs access")).toBeDefined();
  },
);

test("Clear uses only its blocked Step's Open items, then its Handoff, then an explicit fallback", async () => {
  const blocked = {
    ...failure,
    error: undefined,
    step: "ship",
    status: "blocked",
    handoff: "## Open items\nUnassigned notes",
  };
  const ship = { name: "ship", status: "blocked" };
  const handoff =
    "## Produced\nBranch\n## Open items\n```\n## Example\n```\nApprove access\n## Decisions and why\nPending";
  await queue([
    { ...blocked, steps: [{ ...ship, handoff }] },
    { ...blocked, id: "legacy", steps: [{ ...ship, handoff: "Legacy explanation\n## Open items\nNone" }] },
    { ...blocked, id: "missing", steps: [ship] },
    { ...blocked, id: "unknown", steps: [{ ...ship, status: "done", handoff: "## Open items\nOther work" }] },
    { ...blocked, id: "live", status: "running", steps: [{ ...ship, status: "running", handoff }] },
  ]);
  const blockers = screen.getAllByRole("region", { name: "Blocker" });
  expect(blockers.map((b) => b.textContent)).toEqual([
    "```\n## Example\n```\nApprove access",
    "Legacy explanation\n## Open items\nNone",
    "Blocker details unavailable.",
    "Blocker details unavailable.",
  ]);
  expect(screen.getAllByRole("button", { name: "Open Task" })).toHaveLength(4);
});

test.each([
  "wrong ask",
  "resumed",
  "uncertain reply",
  "wrong session",
  "wrong attempt",
  "wrong run",
  "missing position",
  "stale output",
])("keeps an uncertain Question usable: %s", async (reason) => {
  const run = { ...dev, generation: 2, steps: [{ name: "implement", sessionId: "s" }] };
  const context = {
    runId: reason === "wrong run" ? "old" : run.runId,
    generation: reason === "wrong attempt" ? 1 : 2,
    step: "implement",
    sessionId: reason === "wrong session" ? "other" : "s",
    resumed: reason === "resumed",
    uncertainReply: reason === "uncertain reply",
    position: reason === "missing position" || reason === "stale output" ? undefined : 1,
    events: [
      { id: "prior", kind: "assistant", text: "Unverified" },
      { id: reason === "wrong ask" ? "another" : "middle", kind: "ask", text: "Implementation" },
    ],
  };
  const { user, posts } = await queue(
    [{ ...run, questions: [{ ...dev.questions[0], context }] }],
    undefined,
    undefined,
    {
      ...run,
      runId: reason === "stale output" ? "replacement" : run.runId,
      steps: [
        { ...run.steps[0], output: "Mixed output", sessionOutput: "Matching raw text", diffs: [] },
        { name: "other", output: "Sibling", diffs: [] },
      ],
    },
  );
  expect(screen.getByText("Recent context unavailable")).toBeDefined();
  expect(screen.queryByText("Unverified")).toBeNull();
  if (reason === "stale output") {
    await user.click(screen.getByRole("button", { name: "Raw Session output" }));
    expect(await screen.findByText("Raw output unavailable")).toBeDefined();
  } else if (["wrong ask", "resumed", "missing position", "uncertain reply"].includes(reason)) {
    await user.click(screen.getByRole("button", { name: "Raw Session output" }));
    expect(await screen.findByRole("region", { name: "Raw Session output" })).toHaveProperty(
      "textContent",
      "Matching raw text",
    );
    expect(screen.queryByText("Sibling")).toBeNull();
  } else expect(screen.queryByText("Raw Session output")).toBeNull();
  await user.type(screen.getByRole("textbox"), "Proceed");
  await user.click(screen.getByRole("button", { name: "Preview reply" }));
  await user.click(screen.getByRole("button", { name: "Send reply" }));
  expect(posts).toEqual(["/answer/dev/run2/middle"]);
});

test("a plain ask appears once with its reply box, without dropping earlier identical output", async () => {
  const { user } = await queue([
    {
      ...dev,
      generation: 0,
      steps: [{ name: "implement", sessionId: "s" }],
      questions: [
        {
          ...dev.questions[0],
          context: {
            runId: dev.runId,
            generation: 0,
            step: "implement",
            sessionId: "s",
            resumed: false,
            position: 2,
            events: [
              { id: "prior", kind: "assistant", text: "Implementation" },
              { id: "turn", kind: "assistant", text: "Implementation" },
              { id: "middle", kind: "ask", text: "Implementation", plainFrom: 1 },
            ],
          },
        },
      ],
    },
  ]);
  expect(screen.getAllByText("Implementation")).toHaveLength(2);
  await user.type(screen.getByRole("textbox", { name: "Reply" }), "ok");
  await user.click(screen.getByRole("button", { name: "Preview reply" }));
  expect(screen.getByText("ok")).toBeDefined();
});

test("queue and Task show only the exchange through the selected ask", async () => {
  const source = { runId: review.runId, generation: 2, resumed: false };
  const events = [
    { id: "intro", kind: "assistant", text: "Opening" },
    { id: "prior", kind: "ask", text: "First reviewer" },
    { id: "answer", kind: "human", text: "Yes\nin full" },
    { id: "one", kind: "assistant", text: "Again" },
    { id: "tool", kind: "tool", text: "Inspect" },
    { id: "next-tool", kind: "tool", text: "Read" },
    { id: "two", kind: "assistant", text: "Again" },
    { id: "first", kind: "ask", text: "First reviewer" },
    { id: "after", kind: "assistant", text: "Too late" },
  ];
  const { user } = await queue([
    {
      ...review,
      generation: 2,
      steps: [
        { name: "a", sessionId: "s1" },
        { name: "b", sessionId: "s2" },
      ],
      questions: [
        {
          ...review.questions[1],
          context: { ...source, resumed: true, step: "a", sessionId: "s1", position: 7, events },
        },
        {
          ...review.questions[0],
          context: {
            ...source,
            step: "b",
            sessionId: "s2",
            position: 1,
            events: [
              { id: "start", kind: "assistant", text: "Sibling" },
              { id: "later", kind: "ask", text: "Second reviewer" },
            ],
          },
        },
      ],
    },
  ]);
  const first = within(screen.getByRole("article", { name: "First reviewer" }));
  expect(screen.getByText("Sibling")).toBeDefined();
  expect(first.queryByText("Sibling")).toBeNull();
  expect(first.queryByText("Too late")).toBeNull();
  expect(first.getByText("Yes in full").textContent).toBe("Yes\nin full");
  expect(first.getAllByText("Again")).toHaveLength(2);
  expect(first.queryByText("Opening")).toBeNull();
  expect(first.queryByText("Inspect")).toBeNull();
  await user.click(first.getByText("Tool activity"));
  expect(first.getByText("Inspect")).toBeDefined();
  expect(first.getByText("Read")).toBeDefined();
  await user.click(first.getByRole("button", { name: "Open Task" }));
  const modal = within(screen.getByRole("dialog"));
  await user.click(modal.getByText("Earlier Session history"));
  expect(
    modal.getByText("Opening").compareDocumentPosition(modal.getByText("Yes in full")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await user.click(modal.getByRole("button", { name: "Jump to reply" }));
  expect(document.activeElement).toBe(modal.getByRole("textbox", { name: "A" }));
});

function gates() {
  const run = { ...dev, questions: [], status: "gate", generation: 4 };
  const pr = "https://github.com/example/lib/pull/17";
  const thread = { path: "src/lib.ts", url: `${pr}#discussion_r1` };
  const hold = { kind: "wait", label: "ready-to-merge", mergeGate: "Ship", pr: "example/lib#17" };
  const readiness = { sha: "abcdef123456789", mergeStatus: "CLEAN", review: "APPROVED", threads: [thread] };
  const merge = { ...run, prUrl: pr, hold, poll: { result: "open", readiness, failures: 0, nextCheck: at(20) } };
  const wait = { ...merge, id: "external", runId: "wait", key: { issue: "lib#3" }, status: "wait" };
  const items = [
    { id: "a", target: { kind: "jira-comment", locator: "APP-12" }, content: "Plan", why: "Schedule", include: true },
    { id: "b", target: { kind: "slack-message", locator: "C123" }, content: "Ready", why: "Update", include: false },
  ];
  const post = {
    ...run,
    id: "post",
    runId: "draft",
    key: { issue: "lib#4" },
    batch: { phase: "preview", items, posted: [] },
  };
  return { merge, wait, post, thread, pr };
}

test("Gate Conversation rejects output from a different Session of the same Step", async () => {
  const { post } = gates();
  const step = { name: post.step, sessionId: "current" };
  const { user } = await queue([{ ...post, steps: [step] }], undefined, undefined, {
    ...post,
    steps: [{ ...step, sessionId: "old", output: "Stale context", diffs: [] }],
  });
  await user.click(screen.getByText("Conversation"));
  expect(await screen.findByText("Session output unavailable")).toBeDefined();
  expect(screen.queryByText("Stale context")).toBeNull();
});

test("filters sidebar and decisions together without counting readiness", async () => {
  const { merge } = gates();
  const running = { ...dev, status: "running", questions: [] };
  const paused = { id: "paused", pipeline: "dev", number: 1, params: {}, key: { issue: "lib#7" } };
  const tasks: unknown[] = [running, paused, review];
  const { user, posts } = await queue(tasks);
  const sidebar = within(screen.getByRole("complementary"));
  const tab = (name: RegExp) => screen.getByRole("button", { name });
  async function update(task: unknown, heading: string) {
    tasks[0] = task;
    await refresh();
    await sidebar.findByRole("heading", { name: heading });
  }
  await user.click(tab(/Review · 2/));
  expect(sidebar.queryByRole("article")).toBeNull();
  await user.click(tab(/All · 2/));
  expect(sidebar.getByRole("heading", { name: "Running · 1" })).toBeDefined();
  expect(sidebar.getByText("Run 1: paused")).toBeDefined();
  await update({ ...merge, status: "wait", poll: undefined }, "Waiting · 2");
  await user.click(sidebar.getByText("Run 1: wait"));
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText(/Readiness unknown/)).toBeDefined();
  expect(dialog.queryByText(/Next check/)).toBeNull();
  await update({ ...merge, status: "wait" }, "Waiting · 2");
  await dialog.findByText("abcdef123456");
  expect(dialog.getByText("PR is still open.")).toBeDefined();
  expect(tab(/Dev · 0/)).toBeDefined();
  expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
  await user.click(tab(/^Back to queue$/));
  await user.click(tab(/Review · 2/));
  tasks[0] = merge;
  await refresh();
  await screen.findByRole("button", { name: /All · 3/ });
  expect(sidebar.queryByText("dev · lib#2")).toBeNull();
  expect(tab(/All · 3/)).toBeDefined();
  expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
  await user.click(tab(/Dev · 1/));
  expect(screen.getAllByRole("button", { name: "Merge" })).toHaveLength(1);
  const done = { ...running, status: "done", handoff: "Shipped" };
  await update(done, "Done · 1");
  expect(tab(/Dev · 0/)).toBeDefined();
  expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
  await update({ ...running, number: 2, runId: "next", history: [done] }, "Running · 1");
  await user.click(sidebar.getByText("Run 2: running"));
  const history = within(screen.getByRole("dialog"));
  await user.click(history.getByText("Run 1: done"));
  expect(history.getByText("Shipped")).toBeDefined();
  expect(posts).toEqual([]);
});

test("keeps the Wait condition and known blockers visible when checks fail or are incomplete", async () => {
  const wait = {
    ...dev,
    questions: [],
    status: "wait",
    hold: { kind: "wait", label: "map-clear", issue: "lib#2" },
  };
  const tasks: unknown[] = [
    { ...wait, poll: { result: "error", error: "GitHub unavailable", failures: 1, nextCheck: at(20) } },
  ];
  const { user } = await queue(tasks);
  await user.click(screen.getByText("Run 1: wait"));
  const modal = within(screen.getByRole("dialog"));
  expect(modal.getByText(/GitHub unavailable/)).toBeDefined();
  expect(screen.getByText(/waiting for open planning tickets to close/i)).toBeDefined();
  expect(screen.getByText(/Next check/).textContent).toContain(new Date(at(20)).toLocaleString());
  tasks[0] = { ...wait, poll: { result: "unknown", blockers: ["lib#8"], failures: 0, nextCheck: at(30) } };
  await refresh();
  await modal.findByText(/Waiting on lib#8/);
  expect(screen.getByText(/Readiness unknown/)).toBeDefined();
  expect(screen.getByText(/Next check/).textContent).toContain(new Date(at(30)).toLocaleString());
  expect(screen.queryByText(/GitHub unavailable/)).toBeNull();
  expect(screen.getByRole("button", { name: "All · 0" })).toBeDefined();
});

test("shows the ongoing PR check beside a Reaction's Posting Gate, not as a second action", async () => {
  const { post, wait } = gates();
  const hold = { ...wait.hold, active: { name: "respond", event: "review-feedback", ids: ["1"] } };
  const tasks: unknown[] = [
    { ...post, hold, poll: { result: "error", error: "Check timed out", failures: 1, nextCheck: at(20) } },
  ];
  await queue(tasks);
  const decision = within(screen.getByRole("article"));
  expect(decision.getByText(/Active: respond/)).toBeDefined();
  expect(decision.getByText(/Check timed out/)).toBeDefined();
  expect(decision.getByText(/Next check/).textContent).toContain(new Date(at(20)).toLocaleString());
  expect(decision.getByRole("button", { name: "Approve (1)" })).toBeDefined();
  expect(screen.getByRole("button", { name: /All · 1/ })).toBeDefined();
  expect(within(screen.getByRole("complementary")).queryByRole("article")).toBeNull();
  tasks[0] = { ...post, hold, status: "running", batch: undefined };
  await refresh();
  await screen.findByRole("heading", { name: "Running · 1" });
  expect(screen.getByRole("button", { name: "All · 0" })).toBeDefined();
  expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
});

test("reviews the produced PR separately from its issue and confirms only the pending Merge Gate", async () => {
  const { merge, wait, post, thread, pr } = gates();
  const { user, posts } = await queue([post, wait, merge]);
  const button = () => screen.getByRole("button", { name: "Merge" });
  expect(button()).toBeDefined();
  await user.click(screen.getByText("dev · lib#2"));
  expect(screen.getByText("Implementation issue: lib#2")).toBeDefined();
  const task = within(screen.getByRole("dialog"));
  expect(task.getByRole("link", { name: pr }).getAttribute("href")).toBe(pr);
  expect(task.getByText(/Produced PR:/)).toBeDefined();
  expect(task.getByText("abcdef123456")).toBeDefined();
  expect(task.getByText(/Merge status: CLEAN. Approvals: APPROVED/)).toBeDefined();
  expect(screen.getByRole("link", { name: thread.path }).getAttribute("href")).toBe(thread.url);
  expect(posts).toEqual([]);
  await user.click(button());
  expect(posts).toEqual(["/merge/dev/run2/4"]);
});

test("a produced PR and clean checks cannot substitute for a missing merge target", async () => {
  const { merge, pr } = gates();
  const { posts } = await queue([{ ...merge, hold: { ...merge.hold, pr: undefined } }]);
  expect(screen.getByRole("link", { name: pr })).toBeDefined();
  expect(screen.getByText(/No recorded merge target/)).toBeDefined();
  expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
  expect(posts).toEqual([]);
});

test("keeps a rejected Merge visible when a new check withdraws the Gate", async () => {
  const { merge, wait, post } = gates();
  const { user } = await queue([post, wait, merge], undefined, () => {
    merge.status = "wait";
    return Response.json("Merge readiness changed", { status: 409 });
  });

  await user.click(screen.getByRole("button", { name: "Merge" }));
  await screen.findByRole("heading", { name: "Waiting · 2" });
  expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("dev · lib#2: Merge readiness changed");
  await user.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

test.each(["Merge", "Approve (1)"])("shows a rejection beside the pending %s action", async (name) => {
  const { merge, post } = gates();
  const { user } = await queue([name === "Merge" ? merge : post], undefined, () =>
    Response.json("Rejected", { status: 400 }),
  );
  const card = within(screen.getByRole("article"));
  await user.click(card.getByRole("button", { name }));
  expect((await card.findByRole("alert")).textContent).toBe("Rejected");
});

test.each([true, false])(
  "reviews targets and confirms the exact Posting selection (include Slack: %s)",
  async (include) => {
    const { post, wait, merge } = gates();
    const tasks = [post, wait, merge];
    const decisions: unknown[] = [];
    const { user, posts } = await queue(tasks, undefined, (body) => {
      decisions.push(JSON.parse(defined(body)));
      tasks.shift();
      return Response.json("Gate no longer pending", { status: 409 });
    });
    const jira = within(screen.getByRole("group", { name: "a: jira-comment at APP-12" }));
    const slack = within(screen.getByRole("group", { name: "b: slack-message at C123" }));
    expect(jira.getByText("Plan")).toBeDefined();
    expect(slack.getByText("Ready")).toBeDefined();
    expect(jira.getByRole("checkbox")).toHaveProperty("checked", true);
    expect(slack.getByRole("checkbox")).toHaveProperty("checked", false);
    await user.click(jira.getByRole("checkbox"));
    if (include) await user.click(slack.getByRole("checkbox"));
    expect(screen.getByText(include ? /1 of 2 selected/ : /0 of 2 selected/)).toBeDefined();
    await user.click(screen.getByText("dev · lib#4"));
    expect(posts).toEqual([]);
    await user.click(screen.getByRole("button", { name: include ? "Approve (1)" : "Skip posting" }));
    await screen.findByRole("button", { name: /All · 1/ });
    expect(posts).toEqual(["/gate/post"]);
    expect(decisions).toEqual([
      {
        action: "approve",
        generation: 4,
        items: [
          { id: "a", include: false, note: "" },
          { id: "b", include, note: "" },
        ],
      },
    ]);
    expect(screen.getByRole("alert").textContent).toContain("dev · lib#4: Gate no longer pending");
  },
);

test("same titles open the correct issues, with expandable context and a separate paused Brief", async () => {
  const paused = { id: "paused", pipeline: "dev", number: 1, params: {}, key: { issue: "two/app#7" } };
  const { user } = await queue([{ ...dev, key: { issue: "one/app#7" } }, paused], (path) => {
    const owner = path.startsWith("/sources/dev") ? "one" : "two";
    return path.includes("/issue/")
      ? {
          access: "available",
          title: "Same title",
          url: `https://github.com/${owner}/app/issues/7`,
          description: "## Summary\n<!-- instructions -->\nFirst line\nSecond line\nLast detail",
        }
      : { sources: [{ role: "Issue", key: `${owner}/app#7` }], brief: `Fix ${owner}` };
  });
  expect(await screen.findByRole("link", { name: "Same title" })).toHaveProperty(
    "href",
    "https://github.com/one/app/issues/7",
  );
  await user.click(screen.getByText("Run 1: paused"));
  expect(await screen.findByRole("link", { name: "Same title" })).toHaveProperty(
    "href",
    "https://github.com/two/app/issues/7",
  );
  expect(screen.getByText("Fix two")).toBeDefined();
  expect(screen.getByRole("button", { name: "Start" })).toHaveProperty("disabled", false);
  await user.click(screen.getByText("Back to queue"));
  const row = within(screen.getByRole("article", { name: "Implementation" }));
  expect(row.getByText("First line Second line")).toBeDefined();
  expect(row.queryByText(/Last detail/)).toBeNull();
  await user.click(row.getByRole("button", { name: "Show source" }));
  expect(row.getByText(/Last detail/)).toBeDefined();
  await user.click(row.getByRole("button", { name: "Open Task" }));
  expect(screen.getByRole("heading", { name: "Task: dev · one/app#7" })).toBeDefined();
});

test("a live Run update adds the Produced PR without replacing the expanded issue", async () => {
  const run = { ...dev, prUrl: "" };
  let changed = false;
  const context = Promise.withResolvers<void>();
  const { user } = await queue([run], async (path) => {
    if (path.includes("/issue/"))
      return { access: "available", title: "Exports", description: changed ? "New" : "First\nSecond\nOriginal" };
    if (path.includes("/pull/")) return { access: "available", title: "Patch" };
    await context.promise;
    const sources = [{ role: "Issue", key: "org/lib#2" }];
    if (run.prUrl) sources.push({ role: "Produced PR", key: "org/lib#3" });
    return { sources };
  });
  expect(screen.queryByText("Source unavailable")).toBeNull();
  context.resolve();
  await user.click(await screen.findByRole("button", { name: "Show source" }));
  changed = true;
  await user.click(screen.getByRole("button", { name: "Open Task" }));
  await screen.findByText("Source changed");
  run.prUrl = "https://github.com/org/lib/pull/3";
  await refresh();
  await screen.findByText("Patch");
  expect(screen.getByText(/Original/)).toBeDefined();
  expect(screen.getByRole("button", { name: "Show changes" })).toBeDefined();
});

test("a forbidden Source refresh shows the daemon error and keeps the stale passage", async () => {
  let forbidden = false;
  const { user } = await queue([dev], (path) => {
    if (!path.includes("/issue/")) return { sources: [{ role: "Issue", key: "org/lib#2" }] };
    if (forbidden) return Response.json("Forbidden", { status: 403 });
    return { access: "available", checkedAt: at(5), title: "Exports" };
  });
  await screen.findByText("Exports");
  forbidden = true;
  await user.click(screen.getByRole("button", { name: "Open Task" }));
  await screen.findByText("Forbidden");
  expect(screen.getByText("Exports")).toBeDefined();
  expect(screen.getByText(`Stale · last checked ${new Date(at(5)).toLocaleString()}`)).toBeDefined();
});

test.each(["denied", "missing"])(
  "offers changes, keeps stale text, then clears it on %s without losing Merge",
  async (access) => {
    const merge = {
      ...dev,
      status: "gate",
      key: { issue: "one/app#7" },
      questions: [],
      hold: { kind: "wait", mergeGate: "Ship", pr: "one/app#8" },
      poll: { readiness: { sha: "abc", threads: [] } },
    };
    let result: object = { access: "available", title: "Original", description: "Private body" };
    const { user } = await queue([merge], (path) => {
      if (path.includes("/issue/")) return { ...result, checkedAt: at(10) };
      if (path.includes("/pull/")) return { access: "available", title: "Patch" };
      return {
        sources: [
          { role: "Issue", key: "one/app#7" },
          { role: "Produced PR", key: "one/app#8" },
        ],
      };
    });
    const click = async (name: string) => user.click(await screen.findByRole("button", { name }));
    await click("Context");
    await screen.findByText("Original");
    expect(screen.getByText("Produced PR")).toBeDefined();
    expect(screen.queryByRole("link", { name: "Original" })).toBeNull();
    result = { access: "available", title: "Changed", description: "Updated body" };
    await click("Open Task");
    await screen.findByText("Source changed");
    expect(screen.getByText("Private body")).toBeDefined();
    await click("Show changes");
    expect(screen.getByText("Changed")).toBeDefined();
    result = { access: "stale" };
    await click("Back to queue");
    await screen.findByText(/Stale.*last checked/i);
    expect(screen.getByText("Updated body")).toBeDefined();
    result = { access };
    await click("Retry source");
    await screen.findByText("Source unavailable");
    expect(screen.queryByText(/Changed|Updated body|Private body/)).toBeNull();
    expect(screen.getByRole("button", { name: "Merge" })).toHaveProperty("disabled", false);
  },
);

test("a refused refresh hides shared PR text in every reviewer card and leaves the related PR distinct", async () => {
  let refused = false;
  const { user } = await queue([{ ...review, key: { target: "org/app#1" } }], (path) => {
    if (path.endsWith("/1"))
      return refused ? { access: "denied", checkedAt: at(15) } : { access: "available", title: "Restricted change" };
    if (path.endsWith("/2")) return { access: "available", title: "Context change" };
    return {
      sources: [
        { role: "Review target", key: "org/app#1" },
        { role: "Related PR", key: "org/app#2" },
      ],
    };
  });
  await waitFor(() => expect(screen.getAllByText("Restricted change")).toHaveLength(2));
  const card = within(screen.getByRole("article", { name: "Second reviewer" }));
  expect(card.getByText("Review target")).toBeDefined();
  expect(card.getByText("Related PR")).toBeDefined();
  refused = true;
  await user.click(card.getByRole("button", { name: "Open Task" }));
  await waitFor(() => expect(screen.queryAllByText("Restricted change")).toHaveLength(0));
  expect(within(screen.getByRole("dialog")).getByText("Context change")).toBeDefined();
  expect(screen.getByRole("heading", { name: "Task: review · target: org/app#1" })).toBeDefined();
});

test("a failed source list can be retried without losing the kickoff Brief or the reply", async () => {
  let offline = true;
  const { user } = await queue([{ ...dev, inputs: { brief: "Preserve exports" } }], (path) => {
    if (offline) return Response.json("Offline", { status: 503 });
    if (path.includes("/issue/")) return { access: "available", title: "Export format" };
    return { sources: [{ role: "Issue", key: "org/lib#2" }] };
  });
  expect(screen.getByText("Preserve exports")).toBeDefined();
  await user.type(screen.getByRole("textbox"), "Keep the header");
  offline = false;
  await user.click(await screen.findByRole("button", { name: "Retry source" }));
  expect(await screen.findByText("Export format")).toBeDefined();
  expect(screen.getByRole("textbox")).toHaveProperty("value", "Keep the header");
});

test("planning names both keys, previews the child Question and identifies a chart before publication", async () => {
  const ticket = { ...dev, pipeline: "ticket", wayfinder: "ticket", key: { map: "org/app#1", ticket: "org/app#2" } };
  const chart = {
    id: "chart",
    number: 1,
    pipeline: "chart",
    wayfinder: "chart",
    params: {},
    key: { repo: "org/app", idea: "Schedule exports" },
  };
  const { user } = await queue([ticket, chart], (path) => {
    if (path === "/sources/chart") return { sources: [] };
    if (path.endsWith("/2"))
      return {
        access: "available",
        title: "Retention",
        description: "Map: org/app#1\n## Question\nHow many days?\n## Context\nPolicy",
      };
    if (path.endsWith("/1"))
      return { access: "available", title: "Exports", url: "https://github.com/org/app/issues/1" };
    return {
      sources: [
        { role: "Decision", key: "org/app#2" },
        { role: "Map", key: "org/app#1" },
      ],
    };
  });
  expect(await screen.findByText("How many days?")).toBeDefined();
  expect(await screen.findByRole("link", { name: "Exports" })).toHaveProperty(
    "href",
    "https://github.com/org/app/issues/1",
  );
  expect(screen.getByText("chart · repo: org/app / idea: Schedule exports")).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Open Task" }));
  expect(screen.getByRole("heading", { name: "Task: ticket · map: org/app#1 / ticket: org/app#2" })).toBeDefined();
});

test("interleaves individual Questions and filters without changing counts or executing work", async () => {
  const { user, posts } = await queue([review, dev]);
  const messages = () => screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
  expect(messages()).toEqual(["First reviewer", "Implementation", "Second reviewer"]);
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(screen.getByRole("button", { name: /All · 3.*oldest 15m/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: /Dev · 1.*oldest 12m/ })).toBeDefined();
  await user.click(screen.getByRole("button", { name: /Review · 2.*oldest 15m/ }));
  expect(window.scrollTo).toHaveBeenLastCalledWith(0, 0);
  expect(messages()).toEqual(["First reviewer", "Second reviewer"]);
  expect(screen.getByRole("heading", { name: "Needs thought · 2" })).toBeDefined();
  const later = within(screen.getByRole("article", { name: "Second reviewer" }));
  expect(later.getByText("Question · 10m")).toBeDefined();
  expect(posts).toEqual([]);
});

test("orders by effort and age, preserving ties and putting unknown ages last without authorizing Merge", async () => {
  function run(id: string, status: string, waitingSince = {}) {
    return { ...dev, id, runId: id, key: { issue: id }, generation: 1, status, questions: [], waitingSince };
  }
  const poll = { readiness: { sha: "abc", threads: [] }, nextCheck: at(20) };
  const hold = { kind: "wait", label: "merged", mergeGate: "Ship", pr: "app#5" };
  await queue([
    review,
    run("unknown", "blocked"),
    run("retry", "failed", { "1:1:Failure:": at(8) }),
    { ...run("post", "gate", { "1:1:Gate:preview": at(2) }), batch: { phase: "preview", posted: [], items: [] } },
    run("clear", "blocked", { "1:1:Blocked:": at(2) }),
    { ...run("merge", "gate", { "1:1:Gate:": at(6) }), hold, poll },
    { ...run("other", "gate"), poll },
    { ...run("external", "wait"), hold, poll, handoff: "Open items: blocked" },
  ]);
  expect(screen.getByRole("button", { name: /Dev · 6.*oldest 13m/ })).toBeDefined();
  expect(
    screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent)
      .filter((s) => s?.includes(" · ")),
  ).toEqual(["Quick · 2", "Read, then decide · 4", "Needs thought · 2", "Waiting · 1"]);
  expect(screen.getAllByRole("article").map((row) => within(row).getByText(/^dev · |^review · /).textContent)).toEqual([
    "dev · merge",
    "dev · retry",
    "dev · post",
    "dev · clear",
    "dev · unknown",
    "dev · other",
    "review · app#1",
    "review · app#1",
    "dev · external",
  ]);
  expect(screen.getByText("Blocked · unknown")).toBeDefined();
  expect(screen.getAllByRole("button", { name: "Merge" })).toHaveLength(1);
});

test("keeps reviewer previews by destination and sends only the edited reply once", async () => {
  const items = [
    { id: "target", prompt: "Environment", options: [{ id: "stage", label: "Staging" }] },
    { id: "note", prompt: "Notes" },
  ];
  const current = {
    ...review,
    questions: review.questions.map((q) => ({
      ...q,
      items,
      step: q.id === "first" ? "code-review" : "my-code-review",
    })),
  };
  const bodies: unknown[] = [];
  const { user, posts } = await queue([current, dev], undefined, (body) => {
    bodies.push(body && JSON.parse(body));
    return Response.json("Answered");
  });
  const click = (name: string | RegExp) => user.click(screen.getByRole("button", { name }));
  const notes = () => screen.getByRole("textbox", { name: "Notes" });
  const preview = () => within(screen.getByRole("dialog")).getByText(/^target: Environment/).textContent;
  await user.click(within(screen.getByRole("article", { name: "First reviewer" })).getByText("Open Task"));
  await user.click(screen.getByRole("radio", { name: "Staging" }));
  expect(screen.getByRole("button", { name: "Preview reply" })).toHaveProperty("disabled", true);
  await user.type(notes(), "Friday");
  await click("Preview reply");
  await click(/Question 2:/);
  expect(notes()).toHaveProperty("value", "");
  await user.type(screen.getByRole("textbox", { name: "Environment" }), "local");
  await user.type(notes(), "Monday");
  await click("Preview reply");
  await click("Back to queue");
  await click(/Dev · 1/);
  await click(/Review · 2/);
  await user.click(within(screen.getByRole("article", { name: "First reviewer" })).getByText("Open Task"));
  expect(preview()).toBe("target: Environment\nstage\n\nnote: Notes\nFriday");
  await click("Edit");
  await user.type(notes(), " only");
  await click("Preview reply");
  expect(within(screen.getByRole("dialog")).getByText(/^Task: review · app#1 · Run 1/).textContent).toContain(
    "run1 · Step: code-review · Question: first",
  );
  expect(preview()).toBe("target: Environment\nstage\n\nnote: Notes\nFriday only");
  await user.dblClick(screen.getByRole("button", { name: "Send reply" }));
  await screen.findByText("Reply sent");
  expect(screen.queryByRole("button", { name: "Send reply" })).toBeNull();
  expect(posts).toEqual(["/answer/review/run1/first"]);
  expect(bodies).toEqual([{ target: "stage", note: "Friday only" }]);
  await click(/Question 2:/);
  expect(preview()).toBe("target: Environment\nlocal\n\nnote: Notes\nMonday");
});

test("after reload, Back returns to the queue rather than the pre-reload Task", async () => {
  history.pushState({ task: { key: JSON.stringify([dev.id, dev.runId, dev.number, "middle"]) } }, "");
  const { user } = await queue([review, dev]);
  await user.click(screen.getByText("Question · 10m"));
  history.back();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(history.state?.task).toBeUndefined();
});

test("an alert returns to All and a resolved Forward visit leaves no Task entry active", async () => {
  const click = vi.fn();
  vi.stubGlobal("focus", vi.fn());
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      set onclick(handler: () => void) {
        click.mockImplementation(handler);
      }
      close() {}
    },
  );
  const tasks = [review, dev];
  const { user, alerts } = await queue(tasks);
  await user.click(screen.getByRole("button", { name: /Dev · 1/ }));
  await user.click(screen.getByRole("button", { name: "Open Task" }));
  alerts.dispatchEvent(new MessageEvent("alert", { data: JSON.stringify({ kind: "Question", count: 1 }) }));
  act(() => {
    click();
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("button", { name: /All · 3/ }).getAttribute("aria-pressed")).toBe("true");
  history.forward();
  await screen.findByRole("heading", { name: "Task: dev · lib#2" });
  tasks.pop();
  await refresh();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(history.state?.task).toBeUndefined());
});

test("returning to the queue brings reading order up to date without losing drafts", async () => {
  const current = structuredClone(dev);
  const { user } = await queue([review, current]);
  await user.type(screen.getByRole("textbox", { name: "A" }), "Draft");
  current.waitingSince.middle = at(-1);
  await refresh();
  await screen.findByText("Question · 16m");
  await user.click(screen.getByText("Question · 10m"));
  history.back();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getAllByRole("heading", { level: 3 })[0]?.textContent).toBe("Implementation");
  expect(screen.getByRole("textbox", { name: "A" })).toHaveProperty("value", "Draft");
});

test("browser Back returns from sibling requests to the filtered queue in one step", async () => {
  const { user } = await queue([review, dev]);
  const filter = () => screen.getByRole("button", { name: /Review · 2/ });
  await user.click(filter());
  await user.click(screen.getByText("Question · 10m"));
  await user.click(screen.getByRole("button", { name: "Question 1: First reviewer" }));
  history.back();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(filter().getAttribute("aria-pressed")).toBe("true"));
  expect(screen.queryByRole("heading", { name: "Implementation" })).toBeNull();
  await user.click(screen.getByRole("button", { name: /Dev · 1/ }));
  expect(screen.getByRole("heading", { name: "Implementation" })).toBeDefined();
});

test("opens the exact request from a row or button and keeps sibling replies independent", async () => {
  const { user, posts } = await queue([review, dev]);
  const button = (name: string) => screen.getByRole("button", { name });
  const later = within(screen.getByRole("article", { name: "Second reviewer" }));
  await user.type(later.getByRole("textbox"), "Later reply");
  expect(screen.getAllByRole("article")).toHaveLength(3);
  await user.click(later.getByRole("button", { name: "Open Task" }));
  expect(document.activeElement).toBe(within(screen.getByRole("dialog")).getByRole("heading", { level: 1 }));
  expect(screen.getByRole("heading", { name: "Second reviewer" })).toBeDefined();
  expect(screen.getAllByRole("list", { name: "Pipeline" })).toHaveLength(1);
  expect(screen.queryByRole("textbox", { name: "A" })).toBeNull();
  await user.click(button("Question 1: First reviewer"));
  await user.type(screen.getByRole("textbox", { name: "A" }), "First reply");
  await user.click(button("Back to queue"));
  await waitFor(() => expect(document.activeElement).toBe(later.getByRole("button", { name: "Open Task" })));
  await user.click(screen.getByText("Question · 10m"));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "Later reply");
  await user.click(button("Preview reply"));
  await user.click(button("Send reply"));
  expect(posts).toEqual(["/answer/review/run1/later"]);
  await user.click(button("Question 1: First reviewer"));
  expect(screen.getByRole("textbox", { name: "A" })).toHaveProperty("value", "First reply");
});

test("shows shared recovery actions only in Task view for concurrent Questions", async () => {
  const { user } = await queue([review]);
  expect(screen.queryByRole("button", { name: "Stop Step" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Cancel Run" })).toBeNull();
  await user.click(screen.getByText("Question · 10m"));
  expect(screen.getByRole("button", { name: "Stop Step" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Cancel Run" })).toBeDefined();
});

test("a replacement Run or Question cannot reuse a preview or send its answers", async () => {
  const tasks = [structuredClone(dev)];
  const { user, posts } = await queue(tasks);
  for (const change of [
    { runId: "replacement" },
    { questions: [{ id: "next", message: "Implementation", items: [] }] },
  ]) {
    await user.type(screen.getByRole("textbox"), "Pending note");
    await user.click(screen.getByRole("button", { name: "Preview reply" }));
    tasks[0] = { ...defined(tasks[0]), ...change };
    await refresh();
    expect(await screen.findByRole("textbox")).toHaveProperty("value", "");
    expect(screen.queryByRole("button", { name: "Send reply" })).toBeNull();
  }
  expect(posts).toEqual([]);
});

test("refetch selects the oldest pending sibling, then returns to the selected Pipeline", async () => {
  const current = structuredClone(review);
  const { user } = await queue([current, dev]);
  await user.click(screen.getByRole("button", { name: /Review · 2/ }));
  await user.click(screen.getByText("Question · 10m"));
  await user.type(screen.getByRole("textbox"), "Later reply");
  await user.click(screen.getByRole("button", { name: "Preview reply" }));
  current.questions.shift();
  await user.click(screen.getByRole("button", { name: "Send reply" }));
  await screen.findByRole("textbox", { name: "A" });
  expect(document.activeElement).toBe(within(screen.getByRole("dialog")).getByRole("heading", { level: 1 }));
  expect(screen.getByRole("button", { name: "Back to queue" })).toBeDefined();
  await user.type(screen.getByRole("textbox", { name: "A" }), "One");
  await user.type(screen.getByRole("textbox", { name: "B" }), "Two");
  await user.click(screen.getByRole("button", { name: "Preview reply" }));
  current.questions.shift();
  await user.click(screen.getByRole("button", { name: "Send reply" }));
  const tab = await screen.findByRole("button", { name: /Review · 0/ });
  expect(document.activeElement).toBe(tab);
});
