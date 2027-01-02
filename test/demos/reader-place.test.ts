import assert from "node:assert/strict";
import { test } from "vitest";
import { fixture } from "../fixture.ts";
import { record } from "./record.ts";

const since = Date.now() - 10 * 60_000;

function question(number: number, pipeline = "dev", message = `Question ${number}`) {
  const id = `task${number}`;
  return {
    id,
    runId: id,
    number: 1,
    pipeline,
    key: { issue: `app#${number}` },
    params: {},
    startingSha: "abc",
    step: "implement",
    status: "waiting",
    questions: [{ id, message, items: [] }],
    waitingSince: { [id]: since + number * 1_000 },
  };
}

test("live queue changes preserve a Question draft and caret", async (t) => {
  const { cli } = fixture(t);
  const tasks = [question(1), question(3), question(4), question(5), question(6), question(7)];
  const { page, click, shot } = await record(t, "reader-live-updates");
  await page.route("**/tasks", (route) => route.fulfill({ json: tasks }));
  await page.route("**/sources/*", (route) => route.fulfill({ json: { sources: [] } }));
  await page.route("**/runs/*", (route) => route.fulfill({ json: { steps: [] } }));
  await page.goto((await cli("open", "--print")).stdout.trim());

  const article = page.getByRole("article", { name: "Question 4" });
  const passage = article.getByRole("heading", { name: "Question 4" });
  const reply = article.getByRole("textbox", { name: "Reply" });
  await reply.waitFor();
  await passage.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const position = () => passage.evaluate((el) => el.getBoundingClientRect().top);
  await click(reply);
  await reply.fill("Draft answer");
  await reply.press("ArrowLeft");
  await reply.press("Shift+ArrowLeft");
  const top = await position();
  await shot("draft-in-place", false);

  async function update(message: string) {
    const refreshed = page.waitForResponse("**/tasks");
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await refreshed;
    await page.getByRole("heading", { name: message, exact: true }).waitFor();
    const offset = (await position()) - top;
    assert.ok(Math.abs(offset) <= 1, `Passage moved ${offset}px`);
    assert.deepEqual(
      await reply.evaluate((el: HTMLTextAreaElement) => [
        el === document.activeElement,
        el.selectionStart,
        el.selectionEnd,
      ]),
      [true, 10, 11],
    );
  }

  tasks.push(question(2));
  await update("Question 2");
  await shot("question-added", false);
  tasks[0] = question(1, "dev", "A longer Question replaces the first item");
  tasks[3] = {
    ...question(5, "dev", "Question 5 moves earlier"),
    waitingSince: { task5: since + 3_500 },
  };
  await update("A longer Question replaces the first item");
  await shot("draft-after-reorder", false);
});

test("Back restores the selected pipeline and reading position", async (t) => {
  const { cli } = fixture(t);
  const tasks = [
    question(1),
    question(2, "review", "Review release notes"),
    question(3, "review", "Check API compatibility"),
    question(4),
    question(5, "review", "Verify release checks"),
    question(6, "review", "Confirm rollout timing"),
    question(7, "review", "Review the migration plan"),
  ];
  const { page, click, shot } = await record(t, "reader-back");
  await page.route("**/tasks", (route) => route.fulfill({ json: tasks }));
  await page.route("**/sources/*", (route) => route.fulfill({ json: { sources: [] } }));
  await page.route("**/runs/*", (route) => route.fulfill({ json: { steps: [] } }));
  await page.goto((await cli("open", "--print")).stdout.trim());

  const review = page.getByRole("button", { name: /^Review ·/ });
  await click(review);
  const article = page.getByRole("article", { name: "Verify release checks" });
  const passage = article.getByRole("heading", { name: "Verify release checks" });
  await passage.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const position = () => passage.evaluate((el) => el.getBoundingClientRect().top);
  const top = await position();
  assert.ok((await page.evaluate(() => window.scrollY)) > 0);
  await shot("filtered-queue", false);

  await click(article.getByRole("button", { name: "Open Task" }));
  await page.getByRole("heading", { name: /^Task:/ }).waitFor();
  await shot("task-open", false);
  await click(page.getByRole("button", { name: "Back to queue" }));
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: /^Review ·/, pressed: true }).waitFor();
  assert.ok(Math.abs((await position()) - top) <= 1);
  await shot("queue-restored", false);
});
