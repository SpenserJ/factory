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

async function queue(tasks: unknown[], respond?: (body?: string) => Response) {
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
      if (respond) return respond(init.body?.toString());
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

function gates() {
  const run = { ...dev, questions: [], status: "gate", generation: 4 };
  const pr = "https://github.com/example/lib/pull/17";
  const thread = { path: "src/lib.ts", url: `${pr}#discussion_r1` };
  const hold = { kind: "wait", label: "ready-to-merge", mergeGate: "Ship", pr: "example/lib#17" };
  const readiness = { sha: "abcdef123456789", mergeStatus: "CLEAN", review: "APPROVED", threads: [thread] };
  const merge = { ...run, prUrl: pr, hold, poll: { result: "open", readiness, nextCheck: at(20) } };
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

test("reviews the produced PR separately from its issue and confirms only the pending Merge Gate", async () => {
  const { merge, wait, post, thread, pr } = gates();
  const { user, posts } = await queue([post, wait, merge]);
  const button = () => screen.getByRole("button", { name: "Merge" });
  expect(button()).toBeDefined();
  await user.click(screen.getByText("dev · lib#2"));
  expect(screen.getByText("Implementation issue: lib#2")).toBeDefined();
  const task = within(screen.getByRole("article"));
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
  const { user } = await queue([post, wait, merge], () => {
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
  const { user } = await queue([name === "Merge" ? merge : post], () => Response.json("Rejected", { status: 400 }));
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
    const { user, posts } = await queue(tasks, (body) => {
      decisions.push(JSON.parse(body!));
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
    await screen.findByRole("heading", { name: "Needs you" });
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
