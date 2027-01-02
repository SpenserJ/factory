// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { client } from "./client.ts";
import { QuestionCard, QuestionDrafts } from "./questions.tsx";

afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});

function questionPage() {
  const question = { id: "question", step: "review", message: "Proceed?", items: [] };
  const run = {
    id: "task",
    runId: "original",
    generation: 0,
    steps: [],
    pipeline: "dev",
    key: { issue: "app#1" },
    number: 1,
    params: {},
  };
  const other = { ...run, runId: "replacement" };
  const tasks = [run, other].map((task) => ({ ...task, questions: [question] }));
  const page = (visible?: typeof run) => (
    <QueryClientProvider client={client}>
      <QuestionDrafts tasks={tasks}>{visible && <QuestionCard run={visible} question={question} />}</QuestionDrafts>
    </QueryClientProvider>
  );
  return { page, run, other };
}

test("a preview survives a form remount but not a change of Run or a new page", async () => {
  const user = userEvent.setup();
  const { page, run, other } = questionPage();
  const view = render(page(run));
  await user.type(screen.getByRole("textbox"), "Original only");
  await user.click(screen.getByRole("button", { name: "Preview reply" }));
  view.rerender(page());
  view.rerender(page(other));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "");
  view.rerender(page(run));
  expect(screen.getByText("Original only")).toBeDefined();
  view.unmount();
  render(page(run));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "");
});

test("a failed send stays with its preview across remounts until Edit", async () => {
  const user = userEvent.setup();
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", () => response.promise);
  const { page, run, other } = questionPage();
  const view = render(page(run));
  await user.type(screen.getByRole("textbox"), "Original only");
  await user.click(screen.getByRole("button", { name: "Preview reply" }));
  await user.click(screen.getByRole("button", { name: "Send reply" }));
  view.rerender(page());
  view.rerender(page(other));
  response.resolve(Response.json("Send failed", { status: 500 }));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(screen.queryByRole("alert")).toBeNull();
  view.rerender(page(run));
  expect(screen.getByRole("alert").textContent).toBe("Send failed");
  await user.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("textbox")).toHaveProperty("value", "Original only");
});

test("preview, clear and edit a Question before sending one reply", async () => {
  const user = userEvent.setup();
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    requests.push({ path, method: init.method, body: JSON.parse(String(init.body)) });
    return Response.json({});
  });
  const id = crypto.randomUUID();
  render(
    <QueryClientProvider client={client}>
      <QuestionDrafts tasks={[]}>
        <QuestionCard
          run={{
            id: "release",
            runId: "run",
            generation: 0,
            steps: [],
            pipeline: "dev",
            key: { issue: "app#1" },
            number: 1,
            params: {},
          }}
          question={{
            id,
            message: "Plan release",
            items: [
              {
                id: "target",
                prompt: "Environment",
                context: "Choose a safe target",
                options: [
                  { id: "stage", label: "Staging" },
                  { id: "prod", label: "Production" },
                ],
                recommended: { answer: "stage" },
              },
              {
                id: "checks",
                prompt: "Tests",
                multiSelect: true,
                options: [
                  { id: "unit", label: "unit" },
                  { id: "web", label: "web" },
                ],
              },
              { id: "note", prompt: "Notes" },
            ],
          }}
        />
      </QuestionDrafts>
    </QueryClientProvider>,
  );

  const click = (name: string) => user.click(screen.getByRole("button", { name }));
  const target = screen.getByRole("textbox", { name: "Environment" });
  await user.type(target, "stage later");
  expect(target).toHaveProperty("value", "stage later");
  await user.click(screen.getByLabelText("Production"));
  expect(target).toHaveProperty("value", "stage later");
  await click("Use recommendation");
  expect(target).toHaveProperty("value", "stage later");
  await user.clear(target);
  await user.type(target, "Wait until Friday");
  expect(screen.getByLabelText("Staging")).toHaveProperty("checked", true);
  await user.click(screen.getByLabelText("unit"));
  await user.type(screen.getByLabelText("Tests"), "Run twice");
  await user.click(screen.getByLabelText("web"));
  await user.type(screen.getByLabelText("Notes"), "Go ahead");
  await click("Preview reply");
  const preview = () => screen.getByText(/^target: Environment/).textContent;
  const fullReply =
    "target: Environment\nstage\nWait until Friday\n\nchecks: Tests\nunit, web, Run twice\n\nnote: Notes\nGo ahead";
  expect(preview()).toBe(fullReply);

  await click("Edit");
  await click("Clear selection");
  await user.click(screen.getByLabelText("unit"));
  await user.click(screen.getByLabelText("web"));
  await click("Preview reply");
  expect(preview()).toBe("target: Environment\nWait until Friday\n\nchecks: Tests\nRun twice\n\nnote: Notes\nGo ahead");

  await click("Edit");
  await user.click(screen.getByLabelText("Staging"));
  await user.click(screen.getByLabelText("unit"));
  await user.click(screen.getByLabelText("web"));
  await user.type(screen.getByLabelText("Notes"), " now");
  await click("Preview reply");
  expect(preview()).toBe(`${fullReply} now`);
  expect(requests).toHaveLength(0);
  await click("Send reply");
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests).toEqual([
    {
      path: `/answer/release/run/${id}`,
      method: "POST",
      body: { target: "stage\nWait until Friday", checks: ["unit", "web", "Run twice"], note: "Go ahead now" },
    },
  ]);
});
