// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { client } from "./client.ts";
import { Tasks } from "./tasks.tsx";

afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const at = (minute: number) => Date.UTC(2026, 0, 1, 10, minute);
const review = {
  id: "review",
  runId: "run1",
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

async function queue(tasks: unknown[], rejection?: string) {
  vi.spyOn(Date, "now").mockReturnValue(at(15));
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener() {}
      close() {}
    },
  );
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts.push(path);
      if (rejection) return Response.json(rejection, { status: 409 });
    }
    return Response.json(path === "/tasks" ? tasks : { steps: [] });
  });
  render(
    <QueryClientProvider client={client}>
      <Tasks />
    </QueryClientProvider>,
  );
  await screen.findAllByRole("article");
  return { user: userEvent.setup(), posts };
}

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

test("shows the review pair and actual Retry scope before expanding either view", async () => {
  const { user, posts } = await queue(
    [failure, { ...review, status: "running", questions: [] }],
    "Step attempt changed. Refresh and try again.",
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
  progress();
  await user.click(screen.getByRole("button", { name: "Open Task" }));
  progress();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText("Step attempt changed. Refresh and try again.");
  expect(posts).toEqual(["/retry/dev/7"]);
  progress();
});

test("keeps the review pair in place without listing unrelated finished Steps", async () => {
  await queue([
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
  const progress = screen.getByRole("region", { name: "Step progress" });
  expect(progress.textContent).toMatch(
    /3 of 6 Steps completed.*Parallel reviews.*done: left.*done: right.*running: address-review/,
  );
  expect(progress.textContent).not.toMatch(/plan|draft\.post|respond\.1/);
});

test("keeps concurrent statuses and branch errors separate without guessing topology or error ownership", async () => {
  await queue([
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
  const [unknown, active] = screen.getAllByRole("region", { name: "Step progress" });
  expect(unknown?.textContent).toContain("Run: Closed");
  expect(unknown?.textContent).not.toMatch(/Steps completed|Parallel reviews/);
  expect(screen.getByText("Retry checks the PR again.")).toBeDefined();
  expect(screen.queryByText("Parallel reviews")).toBeNull();
  expect(active?.textContent).toContain("running: lint");
  expect(active?.textContent).toContain("waiting: test");
  expect(screen.getByRole("alert", { name: "one" }).textContent).toBe("Missing report");
  expect(screen.getByRole("alert", { name: "two" }).textContent).toBe("Could not compile");
  expect(active?.textContent).toContain("Run: Invalid Findings");
});

test("a failed Session summarizes Open items without dumping the Handoff into the alert", async () => {
  const handoff =
    "---\nstatus: failed\nproduced: []\n---\n## Produced\nReport\n## Decisions and why\nStopped\n## Open items\nMissing approval\nMore context";
  const steps = [{ name: "code-review", status: "failed", handoff }];
  const { user } = await queue([{ ...failure, error: undefined, handoff, steps }]);
  expect(screen.getByRole("alert", { name: "code-review" }).textContent).toBe("Missing approval");
  await user.click(screen.getByRole("button", { name: "Context" }));
  expect(screen.getAllByText("Missing approval")).toHaveLength(1);
  expect(screen.getByText(/More context/).textContent).toBe(handoff);
});

test("Retry does not promise a new Session when all posts are already confirmed", async () => {
  const batch = { phase: "retry", items: [{ id: "issue", include: true }], posted: [{ id: "issue" }] };
  await queue([{ ...dev, questions: [], status: "failed", step: "split.post", batch }]);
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
  await queue([{ ...failure, steps: [blockedReview, failure.steps[2]] }]);
  const blocker = screen.getByRole("region", { name: "Blocker" });
  expect(blocker.textContent).toMatch(/my-code-review.*Grant access/);
  expect(screen.getByText(/Retry clears the blocker and starts fresh Sessions for both reviewers/)).toBeDefined();
});

test("Clear identifies both blocked reviewers even when one has no details", async () => {
  const other = { ...blockedReview, name: "code-review", handoff: "---\nstatus: blocked\nproduced: []\n---\n" };
  await queue([
    { ...failure, step: blockedReview.name, status: "blocked", error: undefined, steps: [blockedReview, other] },
  ]);
  const blocker = screen.getByRole("region", { name: "Blocker" });
  expect(blocker.textContent).toMatch(/my-code-review.*Grant access.*code-review.*Blocker details unavailable/);
  expect(screen.getByText(/Clear starts fresh Sessions for both reviewers/)).toBeDefined();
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
    expect(screen.getByRole("alert", { name: step.name }).textContent).toBe("Needs access");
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
  expect(screen.getAllByRole("button", { name: "Clear" })).toHaveLength(4);
});

test("interleaves individual Questions and filters without changing counts or executing work", async () => {
  const { user, posts } = await queue([review, dev]);
  const messages = () => screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
  expect(messages()).toEqual(["First reviewer", "Implementation", "Second reviewer"]);
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(screen.getByRole("button", { name: /All · 3.*oldest 15m/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: /Dev · 1.*oldest 12m/ })).toBeDefined();
  await user.click(screen.getByRole("button", { name: /Review · 2.*oldest 15m/ }));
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
  ).toEqual(["Quick · 2", "Read, then decide · 4", "Needs thought · 2", "Running · 0", "Waiting · 1", "Done · 0"]);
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

test("opens the exact request from a row or button and keeps sibling replies independent", async () => {
  const { user, posts } = await queue([review, dev]);
  const button = (name: string) => screen.getByRole("button", { name });
  const later = within(screen.getByRole("article", { name: "Second reviewer" }));
  await user.type(later.getByRole("textbox"), "Later reply");
  expect(screen.getAllByRole("article")).toHaveLength(3);
  await user.click(later.getByRole("button", { name: "Open Task" }));
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
  expect(screen.getByRole("heading", { name: "Second reviewer" })).toBeDefined();
  expect(screen.getAllByRole("list", { name: "Pipeline" })).toHaveLength(1);
  expect(screen.queryByRole("textbox", { name: "A" })).toBeNull();
  await user.click(button("Question 1: First reviewer"));
  await user.type(screen.getByRole("textbox", { name: "A" }), "First reply");
  await user.click(button("Back to queue"));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /All · 3/ }));
  await user.click(screen.getByText("Question · 10m"));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "Later reply");
  await user.click(button("Preview reply"));
  await user.click(button("Send reply"));
  expect(posts).toEqual(["/answer/review/later"]);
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
  expect(screen.getByRole("button", { name: "Back to queue" })).toBeDefined();
  await user.type(screen.getByRole("textbox", { name: "A" }), "One");
  await user.type(screen.getByRole("textbox", { name: "B" }), "Two");
  await user.click(screen.getByRole("button", { name: "Preview reply" }));
  current.questions.shift();
  await user.click(screen.getByRole("button", { name: "Send reply" }));
  const tab = await screen.findByRole("button", { name: /Review · 0/ });
  expect(document.activeElement).toBe(tab);
});
