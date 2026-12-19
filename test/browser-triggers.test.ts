import assert from "node:assert/strict";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { browserContext } from "./browser.ts";
import { dev } from "./fixture.ts";
import { implementation, leaf, pipelines, pull, rule, searches, waiting } from "./trigger-fixture.ts";

async function dashboard(t: TestContext, { cli }: ReturnType<typeof searches>) {
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(6000);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Triggers and Activations").click();
  return page;
}

test("cancel a waiting search without advancing the competing blocker Wait", async (t) => {
  const context = searches(t);
  const { start, configure, file, get, read, inspect } = context;
  const hold = { kind: "wait", condition: "issue-unblocked", intervalSeconds: 5 };
  configure({ ...pipelines, blocked: { ...dev, items: [hold, ...dev.items] } }, {}, undefined, {
    next: waiting,
    once: rule,
  });
  writeFileSync(file("unknown"), "");
  const source = await start();
  const blocked = await get("queue", "blocked", "app#2", "--workspace", source.workspace);
  const [a] = await inspect(([a, once]) => a?.poll?.result === "empty" && once?.result === "empty");
  const page = await dashboard(t, context);
  await page.getByText(/once · empty/).click();
  await page.getByText(`next · pending search · Source Run ${a!.sourceRun}`).click();
  await page.getByText("Waiting · last result: empty", { exact: false }).waitFor();
  await page.locator(`time[datetime="${new Date(a!.poll!.nextCheck).toISOString()}"]`).waitFor();
  await page.getByRole("button", { name: "Cancel Activation" }).click();
  await page.getByText(/next · cancelled/).waitFor();
  assert.equal((await read("triggers")).activations[0].result, "cancelled");
  assert.equal((await read("show", blocked.id)).status, "wait");
});

test("pending and skipped PRs do not turn an accepted Task into a partial failure", async (t) => {
  const context = searches(t);
  const { enable, respond, start, inspect, time, activations } = context;
  enable({ next: { ...rule, take: 2 } });
  const pages = [[pull(1), pull(2)]];
  respond(pages, {}, { 2: { status: 503 } });
  await start();
  await inspect(([a]) => !!a?.items?.[1]?.nextCheck);
  const page = await dashboard(t, context);
  await page.getByText(/next · pending · 1\/2 accepted/).waitFor();
  respond(pages, {}, { 2: { ...pull(2), state: "closed" } });
  time(300);
  const [done] = await activations(1);
  assert.equal(done?.items?.[1]?.result, "skipped");
  await page.getByText(/next · accepted · 1\/2 accepted/).waitFor();
});

test("scheduled partial batch after restart retries only failed PRs and links accepted Tasks", async (t) => {
  const context = searches(t);
  const { enable, get, time, respond, activations, cli } = context;
  const timeZone = "Asia/Kathmandu";
  enable({ morning: { ...rule, source: { cron: "* * * * *", timeZone }, take: 2 } });
  await get("triggers");
  const pages = [[pull(1), pull(2), pull(3)]];
  respond(pages, {}, { 2: { status: 422 } });
  time(60);
  const [a] = await activations(1);
  await cli("stop");
  const page = await dashboard(t, context);
  await page.getByText(/morning · failed · partial success/).click();
  const { nextCheck } = (await get("triggers")).schedules.morning;
  const occurrence = page.locator(`time[datetime="${new Date(nextCheck).toISOString()}"]`);
  const expected = await page.evaluate(({ at, zone }) => new Date(at).toLocaleString(undefined, { timeZone: zone }), {
    at: nextCheck,
    zone: timeZone,
  });
  assert.equal(await occurrence.textContent(), expected);
  await page.locator(`time[datetime="${new Date(a!.scheduledAt!).toISOString()}"]`).waitFor();
  await page.getByText(a!.items![1]!.error!, { exact: true }).waitFor();
  respond(pages);
  await page.getByRole("button", { name: "Retry failed work" }).click();
  await page.getByText(/2\/2 accepted/).waitFor();
  const [done] = await activations(1);
  assert.deepEqual(done?.items?.[0], a?.items?.[0]);
  assert.equal((await get("list")).length, 2);
  const task = done!.items![1]!.task!;
  await page.getByRole("link", { name: new RegExp(task) }).click();
  await page.locator(`#task-${task}:focus`).waitFor();
});

test("disabled Trigger preserves uncertain Claims for rejection, confirmation and targeted release", async (t) => {
  const context = searches(t);
  const { enable, respond, start, activations, file, read } = context;
  enable({ next: { ...implementation, take: "all" } });
  respond([[leaf(2), leaf(3)]], {}, { 2: { offline: true }, 3: { offline: true } });
  await start();
  await activations(1);
  enable({ next: { ...implementation, enabled: false } });
  const page = await dashboard(t, context);
  await page.getByText(/next · cancelled .*uncertain ownership/).click();
  await page.getByRole("button", { name: "Reject ownership" }).first().click();
  await page.getByText("Claim: rejected (me)").waitFor();
  await page.getByRole("button", { name: "Confirm ownership" }).click();
  await page.getByText("Claim: verified (me)").waitFor();
  assert.equal(readFileSync(file("reads"), "utf8").match(/-X /g)?.length, 2);
  writeFileSync(file("assigned-3"), JSON.stringify([{ login: "Me" }, { login: "other" }]));
  await page.getByRole("button", { name: "Release Claim" }).click();
  await page.getByText("Claim: released (me)").waitFor();
  assert.deepEqual(JSON.parse(readFileSync(file("assigned-3"), "utf8")), [{ login: "other" }]);
  assert.deepEqual(JSON.parse(readFileSync(file("assigned-2"), "utf8")), [{ login: "Me" }]);
  assert.equal((await read("list")).length, 1);
});

test("a delayed Release cannot unassign a Task accepted during retry", async (t) => {
  const context = searches(t);
  const { enable, respond, start, activations, file, get } = context;
  enable({ next: implementation });
  respond([[leaf(2)]]);
  writeFileSync(file("fail-create"), "");
  await start();
  const [a] = await activations(1);
  const page = await dashboard(t, context);
  await page.getByText(/next · failed/).click();
  await page.route("**/triggers/*/release", async (route) => {
    unlinkSync(file("fail-create"));
    await get("triggers", "retry", a!.id);
    assert.equal((await activations(1))[0]?.task, a!.id);
    await route.continue();
  });
  await page.getByRole("button", { name: "Release Claim" }).click();
  await page.getByRole("alert").filter({ hasText: "Claim unavailable" }).waitFor();
  await page.getByText(/next · accepted/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Release Claim" }).count(), 0);
  assert.doesNotMatch(readFileSync(file("reads"), "utf8"), /-X DELETE/);
});
