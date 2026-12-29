import assert from "node:assert/strict";
import { existsSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserContext } from "./browser.ts";
import { dev, fixture } from "./fixture.ts";

test("live changes and browser Back keep the same Question passage in place", async (t) => {
  const { cli } = fixture(t);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  function task(number: number, message = `Question ${number}`) {
    const id = `task${number}`;
    return {
      id,
      runId: id,
      number: 1,
      pipeline: "dev",
      key: { issue: `app#${number}` },
      params: {},
      startingSha: "abc",
      step: "implement",
      status: "waiting",
      questions: [{ id, message, items: [] }],
      waitingSince: { [id]: number },
    };
  }
  const tasks = [task(1), task(3), task(4), task(5), task(6), task(7)];
  await page.route("**/tasks", (route) => route.fulfill({ json: tasks }));
  await page.route("**/sources/*", (route) => route.fulfill({ json: { sources: [] } }));
  await page.route("**/runs/*", (route) => route.fulfill({ json: { steps: [] } }));
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Alerts unavailable: disconnected").waitFor({ state: "hidden" });
  const article = page.getByRole("article", { name: "Question 4" });
  const passage = article.getByRole("heading", { name: "Question 4" });
  const reply = article.getByRole("textbox");
  await reply.fill("Draft answer");
  await reply.press("ArrowLeft");
  await passage.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const position = () => passage.evaluate((el) => el.getBoundingClientRect().top);
  const top = await position();
  async function update(message: string) {
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await page.getByRole("heading", { name: message, exact: true }).waitFor();
    const offset = (await position()) - top;
    assert.ok(Math.abs(offset) <= 1, `Passage moved ${offset}px; selection ${await selection()}`);
  }
  const selection = () =>
    reply.evaluate((el: HTMLTextAreaElement) => [el === document.activeElement, el.selectionStart, el.selectionEnd]);
  tasks.push(task(2));
  await update("Question 2");
  assert.deepEqual(await selection(), [true, 11, 11]);
  await reply.press("Shift+ArrowLeft");
  const longer = "Longer passage ".repeat(100).trim();
  tasks[0] = task(1, longer);
  await update(longer);
  assert.deepEqual(await selection(), [true, 10, 11]);
  tasks[3] = { ...task(5, "Moved earlier"), waitingSince: { task5: 0 } };
  await update("Moved earlier");
  assert.ok(
    (await page.getByRole("heading", { name: "Moved earlier" }).evaluate((el) => el.getBoundingClientRect().top)) < 0,
  );
  assert.deepEqual(await selection(), [true, 10, 11]);
  await passage.selectText();
  tasks[4] = { ...task(6, "Also moved"), waitingSince: { task6: 0 } };
  await update("Also moved");
  assert.equal(await page.evaluate(() => getSelection()?.toString()), "Question 4");
  tasks.pop();
  tasks[0] = task(1, "Short again");
  await update("Short again");
  assert.equal(await page.evaluate(() => getSelection()?.toString()), "Question 4");

  await article.getByRole("button", { name: "Open Task" }).click();
  await page.getByRole("heading", { name: /^Task:/ }).waitFor();
  tasks.push(task(2));
  const refreshed = page.waitForResponse("**/tasks");
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await refreshed;
  await page.goBack();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: "Question 2" }).waitFor();
  assert.ok(await article.getByRole("button", { name: "Open Task" }).evaluate((el) => el === document.activeElement));
  assert.ok(Math.abs((await position()) - top) <= 1);
});

test("Task identity sits beside a wide decision and above a narrow one with a two-line excerpt", async (t) => {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), "native");
  await cli("queue", "dev", "app#1", "--workspace", workspace);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.route("**/sources/*/issue/example/app/1", (route) =>
    route.fulfill({ json: { access: "available", title: "Exports", description: "A long description ".repeat(40) } }),
  );
  await page.goto((await cli("open", "--print")).stdout.trim());
  const excerpt = page.getByText(/^A long description/);
  await excerpt.waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const key = await page.getByText("dev · example/app#1", { exact: true }).boundingBox();
    const action = await page.getByRole("heading", { name: "Plan release" }).boundingBox();
    assert.ok(key && action);
    if (width === 1440) assert.ok(key.x + key.width <= action.x);
    else assert.ok(key.y + key.height <= action.y && key.x === action.x);
    assert.ok(
      await excerpt.evaluate((el) => el.clientHeight <= Math.ceil(2 * parseFloat(getComputedStyle(el).lineHeight))),
    );
  }
});

test("Task detail previews a move during a Question and hides recovery after success", async (t) => {
  const { cli, configure, adopt } = fixture(t);
  const { workspace } = adopt();
  configure({ dev: { ...dev, items: [...dev.items, { kind: "step", name: "review", prompt: "/review" }] } });
  writeFileSync(join(workspace, "finish"), "");
  writeFileSync(join(workspace, "ask-implement"), "");
  await cli("queue", "dev", "app#1", "--workspace", workspace);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByText("Run 1: waiting").waitFor();
  await button("Open Task").click();
  await button("Restart Step").click();
  await page.getByText(/Previous Sessions: copilot-/).waitFor();
  await page.getByRole("combobox", { name: "Session" }).selectOption("resume");
  await page.getByText(/context may be outdated/).waitFor();
  await button("Move to Step").click();
  await page.getByText(/Skip: implement/).waitFor();
  await page.getByLabel("Optional instructions").fill("Check local edits");
  await button("Confirm move").click();
  await page.getByText("Run 1: done").waitFor();
  await page.getByText("Run 1: done").click();
  await button("implement: skipped").waitFor();
  await button("review: done").waitFor();
  assert.equal(await button("Restart Step").count(), 0);
});

for (const scenario of ["redirected", "dirty"]) {
  test(`recover from archive refusal: ${scenario}`, async (t) => {
    const { read, cli, home, suite } = fixture(t);
    suite();
    const { id, workspace } = JSON.parse((await cli("queue", "dev", "app#1")).stdout);
    const page = await (await browserContext(t)).newPage();
    page.setDefaultTimeout(5000);
    await page.goto((await cli("open", "--print")).stdout.trim());
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.getByText("Run 1: running").waitFor();
    writeFileSync(join(workspace, "finish"), "");
    await page.getByText("Run 1: done").click();
    if (scenario === "dirty") {
      await button("Archive").waitFor();
      await cli("queue", "dev", "app#1");
      await page.getByText("Run 2: done").click();
    }
    await button("Archive").click();
    assert.ok(!existsSync(join(home, "removal")));
    if (scenario === "redirected") {
      renameSync(workspace, join(home, "outside"));
      symlinkSync(join(home, "outside"), workspace);
      await button("Confirm archive").click();
      await page
        .getByRole("alert")
        .filter({ hasText: /expected factory Workspace/ })
        .waitFor();
      assert.equal(await button("Delete anyway").count(), 0);
      await button("Keep Workspace").click();
    } else {
      writeFileSync(join(workspace, "dirty"), "");
      await button("Confirm archive").click();
      const reason = page.getByRole("alert").filter({ hasText: /Uncommitted edits/ });
      await reason.waitFor();
      assert.equal(await page.getByText(/have not been checked/).count(), 0);
      await page.reload();
      await page.getByText("Run 2: done").click();
      await reason.waitFor();
      await button("Cancel").click();
      await button("Archive").click();
      writeFileSync(join(workspace, "stray"), "");
      await button("Confirm archive").click();
      await page.getByText(/unpushed commits have not been checked/).waitFor();
      await button("Delete anyway").click();
    }
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(existsSync(workspace), scenario === "redirected");
    await cli("stop");
    assert.deepEqual(await read("list"), []);
    assert.equal((await read("show", id)).archived, true);
    const fresh = JSON.parse((await cli("queue", "--paused", "dev", "app#1")).stdout);
    assert.notEqual(fresh.id, id);
    assert.equal(fresh.number, 1);
  });
}

test("browser Start reports setup errors, then streams the Step through its Handoff", async (t) => {
  const { cli, adopt, suite, home } = fixture(t);
  suite();
  writeFileSync(join(home, "fail-create"), "");
  const { workspace } = adopt();
  await cli("queue", "--paused", "dev", "app#3", "--workspace", workspace);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  const path = page.getByLabel("Workspace path");
  await page.getByText("Run 1: paused").click();
  await path.fill("");
  await page.getByRole("button", { name: "Start" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /clone refused/ })
    .waitFor();
  await path.fill(join(workspace, "missing"));
  await page.getByRole("button", { name: "Start" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /ENOENT/ })
    .waitFor();
  await page.reload();
  await page.getByText("Run 1: paused").click();
  await page
    .getByRole("alert")
    .filter({ hasText: /ENOENT/ })
    .waitFor();
  await path.fill(workspace);
  await page.getByRole("button", { name: "Start" }).click();
  await page.getByText("Run 1: running").click();
  await page.getByRole("button", { name: "Session output" }).click();
  await page.getByText("Working now").waitFor();
  await page.route("**/runs/*", (route) => route.abort());
  writeFileSync(join(workspace, "continue"), "");
  await page.getByText("Working now, still running").waitFor();
  writeFileSync(join(workspace, "finish"), "");
  await page.getByRole("dialog").getByText("Run 1: done").waitFor();
  await page.getByRole("button", { name: "Handoff", exact: true }).click();
  await page
    .locator(".pane .markdown")
    .getByText(/No changes needed/)
    .waitFor();
});

test("one-time open shows live queue and removal releases the key", async (t) => {
  const { cli } = fixture(t);
  const url = (await cli("open", "--print")).stdout.trim();
  const { origin } = new URL(url);
  assert.equal((await fetch(`${origin}/paused`)).status, 401);
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(5000);
  await page.goto(url);
  await page.getByText("Nothing needs you here.").waitFor();
  assert.equal((await fetch(url)).status, 401);
  await cli("queue", "--paused", "dev", "app#2");
  await page.getByText("dev · example/app#2", { exact: true }).click();
  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await cli("queue", "--paused", "dev", "app#2");
});
