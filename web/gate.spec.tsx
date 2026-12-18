// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { client } from "./client.ts";
import { Gate } from "./gate.tsx";

afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});

function preview() {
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
          phase: "preview",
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

test("approve only the selected Draft with its edited note", async () => {
  const { user, requests, plan, checks } = preview();
  const includePlan = plan.getByRole("checkbox", { name: "Include" });
  const includeChecks = checks.getByRole("checkbox", { name: "Include" });
  expect(includePlan).toHaveProperty("checked", true);
  expect(includeChecks).toHaveProperty("checked", false);
  expect(screen.getByRole("button", { name: "Approve (1)" })).toBeDefined();
  await user.click(includeChecks);
  expect(screen.getByRole("button", { name: "Approve (2)" })).toBeDefined();
  await user.type(plan.getByRole("textbox", { name: "Notes or edits" }), "Confirm date");
  expect(screen.getByRole("button", { name: "Approve with edits (2)" })).toBeDefined();
  await user.click(includePlan);
  expect(screen.getByRole("button", { name: "Approve (1)" })).toBeDefined();
  await user.type(checks.getByRole("textbox", { name: "Notes or edits" }), "Mention CI");
  expect(requests).toHaveLength(0);
  await user.click(screen.getByRole("button", { name: "Approve with edits (1)" }));
  await waitFor(() =>
    expect(requests).toEqual([
      {
        path: "/gate/release",
        method: "POST",
        body: {
          generation: 3,
          action: "approve",
          items: [
            { id: "plan", include: false, note: "Confirm date" },
            { id: "checks", include: true, note: "Mention CI" },
          ],
        },
      },
    ]),
  );
});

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
