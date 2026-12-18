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

async function queue(tasks: unknown[]) {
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
    if (init.method === "POST") posts.push(path);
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
