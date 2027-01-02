// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { findings } from "../shared/index.ts";
import { first, second } from "../test/findings.ts";
import { client } from "./client.ts";
import { FindingsGate, Gate } from "./gate.tsx";
import { defined } from "@factory/shared";

afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});

test("Finding selections draft a review without posting it", async () => {
  const user = userEvent.setup();
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    requests.push({ path, method: init.method, body: JSON.parse(String(init.body)) });
    return Response.json({});
  });
  render(
    <QueryClientProvider client={client}>
      <FindingsGate id="review" generation={3} findings={findings.parse([first, second])} draftReview />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("button", { name: "Draft review (1 kept)" })).toBeDefined();
  await user.click(within(screen.getByRole("group", { name: /^F1:/ })).getByLabelText("Drop"));
  expect(screen.getByRole("button", { name: "Draft review (0 kept)" })).toBeDefined();
  for (const keep of screen.getAllByLabelText("Keep")) await user.click(keep);
  await user.click(screen.getByRole("button", { name: "Draft review (2 kept)" }));
  expect(requests).toEqual([
    {
      path: "/findings/review",
      method: "POST",
      body: {
        generation: 3,
        items: [
          { id: "F1", action: "keep" },
          { id: "F2", action: "keep" },
        ],
      },
    },
  ]);
});

test("overriding a verdict submits the chosen action and surfaces a changed PR", async () => {
  const user = userEvent.setup();
  const send = vi.fn(async (_path: string, _init: RequestInit) =>
    Response.json("PR closed or changed", { status: 409 }),
  );
  vi.stubGlobal("fetch", send);
  render(
    <QueryClientProvider client={client}>
      <Gate
        id="review"
        generation={4}
        batch={{
          phase: "preview",
          posted: [],
          items: [
            {
              id: "review",
              target: { kind: "github-pr-review", locator: "example/app#2" },
              content: "Feedback",
              why: "Checked",
              include: true,
              review: { event: "COMMENT", comments: [] },
            },
          ],
        }}
      />
    </QueryClientProvider>,
  );
  const verdict = screen.getByLabelText("Review action");
  await user.selectOptions(verdict, "APPROVE");
  expect(screen.getByRole("button", { name: "Submit review: Approve" })).toBeDefined();
  await user.selectOptions(verdict, "REQUEST_CHANGES");
  await user.click(screen.getByRole("button", { name: "Submit review: Request changes" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "PR closed or changed");
  expect(send).toHaveBeenCalledExactlyOnceWith(
    "/gate/review",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        generation: 4,
        action: "approve",
        items: [{ id: "review", include: true, note: "", event: "REQUEST_CHANGES" }],
      }),
    }),
  );
});

test("split previews show labels and require Send back for changes except Skip all", async () => {
  const user = userEvent.setup();
  const target = {
    kind: "github-issue" as const,
    locator: "example/app",
    labels: ["ready-for-agent"],
  };
  const slice = {
    target,
    content: "Sources: https://github.com/example/app/issues/1",
    why: "Required",
    include: true,
  };
  render(
    <QueryClientProvider client={client}>
      <Gate
        id="split"
        generation={1}
        batch={{
          phase: "preview",
          posted: [],
          items: [
            { ...slice, id: "a", title: "Start", blockedBy: [] },
            { ...slice, id: "b", title: "Finish", blockedBy: ["a"] },
          ],
        }}
      />
    </QueryClientProvider>,
  );
  const second = within(screen.getByRole("group", { name: "b: github-issue at example/app" }));
  expect(second.getByRole("link")).toHaveProperty("href", "https://github.com/example/app/issues/1");
  for (const text of ["Finish", "Blocked by: a", "Labels: ready-for-agent"])
    expect(second.getByText(text)).toBeDefined();
  await user.type(second.getByRole("textbox"), "Rename");
  expect(screen.getByRole("button", { name: "Approve (2)" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Send back" })).toHaveProperty("disabled", false);
  await user.clear(second.getByRole("textbox"));
  await user.click(second.getByRole("checkbox"));
  expect(screen.getByRole("button", { name: "Approve (1)" })).toHaveProperty("disabled", true);
  expect(screen.getByText("1 of 2 selected.")).toBeDefined();
  await user.click(defined(screen.getAllByRole("checkbox")[0]));
  expect(screen.getByRole("button", { name: "Skip posting" })).toHaveProperty("disabled", false);
});

test("the heading and action follow the selected review, even after another item", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <Gate
        id="mixed"
        generation={1}
        batch={{
          phase: "preview",
          posted: [],
          items: [
            {
              id: "note",
              target: { kind: "jira-comment", locator: "APP-12" },
              content: "Ready",
              why: "Update",
              include: true,
            },
            {
              id: "review",
              target: { kind: "github-pr-review", locator: "example/app#2" },
              content: "Looks good",
              why: "Checked",
              include: true,
              review: { event: "APPROVE", comments: [] },
            },
          ],
        }}
      />
    </QueryClientProvider>,
  );
  await user.selectOptions(screen.getByRole("combobox"), "COMMENT");
  expect(screen.getByRole("heading", { name: /Comment review on example\/app#2/ })).toBeDefined();
  expect(screen.getByRole("button", { name: "Submit review: Comment" })).toBeDefined();
  await user.click(within(screen.getByRole("group", { name: /^review:/ })).getByRole("checkbox"));
  expect(screen.getByRole("heading", { name: /Review Draft/ })).toBeDefined();
  expect(screen.getByRole("button", { name: "Approve (1)" })).toBeDefined();
});

function preview(phase: "preview" | "revise" = "preview") {
  const user = userEvent.setup();
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    requests.push({ path, method: init.method, body: JSON.parse(String(init.body)) });
    return Response.json({});
  });
  const target = { kind: "jira-comment", locator: "APP-12" } as const;
  render(
    <QueryClientProvider client={client}>
      <Gate
        id="release"
        generation={3}
        batch={{
          phase,
          posted: [],
          items: [
            { id: "plan", target, content: "Release on Friday", why: "Confirm schedule", include: true },
            { id: "checks", target, content: "Tests passed", why: "Share results", include: false },
          ],
        }}
      />
    </QueryClientProvider>,
  );
  const plan = within(screen.getByRole("group", { name: /^plan:/ }));
  const checks = within(screen.getByRole("group", { name: /^checks:/ }));
  return { user, requests, plan, checks };
}

test.each(["preview", "revise"] as const)(
  "notes on included or excluded items require Send back in %s",
  async (phase) => {
    const { user, requests, plan, checks } = preview(phase);
    const includePlan = plan.getByRole("checkbox", { name: "Include" });
    const includeChecks = checks.getByRole("checkbox", { name: "Include" });
    expect(includePlan).toHaveProperty("checked", true);
    expect(includeChecks).toHaveProperty("checked", false);
    expect(screen.getByRole("button", { name: "Approve (1)" })).toBeDefined();
    await user.click(includeChecks);
    expect(screen.getByRole("button", { name: "Approve (2)" })).toBeDefined();
    await user.type(plan.getByRole("textbox", { name: "Notes or edits" }), "Confirm date");
    expect(screen.getByRole("button", { name: "Approve (2)" })).toHaveProperty("disabled", true);
    await user.click(includePlan);
    expect(screen.getByRole("button", { name: "Approve (1)" })).toHaveProperty("disabled", true);
    await user.type(checks.getByRole("textbox", { name: "Notes or edits" }), "Mention CI");
    expect(requests).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Send back" }));
    await waitFor(() =>
      expect(requests).toEqual([
        {
          path: "/gate/release",
          method: "POST",
          body: {
            generation: 3,
            action: "send-back",
            items: [
              { id: "plan", include: false, note: "Confirm date" },
              { id: "checks", include: true, note: "Mention CI" },
            ],
          },
        },
      ]),
    );
  },
);

test("Skip posting submits no selected items", async () => {
  const { user, requests, plan } = preview();
  await user.click(plan.getByRole("checkbox", { name: "Include" }));
  expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
  expect(requests).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Skip posting" }));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        path: "/gate/release",
        method: "POST",
        body: {
          generation: 3,
          action: "approve",
          items: [
            { id: "plan", include: false, note: "" },
            { id: "checks", include: false, note: "" },
          ],
        },
      },
    ]),
  );
});
