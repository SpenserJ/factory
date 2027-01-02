import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "vitest";
import { dev } from "../fixture.ts";
import { pipelines, pull, rule, searches, waiting } from "../trigger-fixture.ts";
import { record } from "./record.ts";

test("inspect and retry a partially accepted Activation", async (t) => {
  const context = searches(t);
  const { enable, respond, start, inspect, cli } = context;
  enable({ next: { ...rule, take: 2 } });
  const pages = [[pull(1), pull(2)]];
  respond(pages, {}, { 2: { status: 422 } });
  await start();
  const [failed] = await inspect(([activation]) => activation?.result === "failed");
  assert.equal(failed?.items?.filter((item) => item.task).length, 1);

  const { page, click, shot } = await record(t, "activation-retry");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Triggers and Activations").click();
  const summary = page.getByText(/next · failed · partial success · 1\/2 accepted/);
  await summary.waitFor();
  await click(summary);
  const retry = page.getByRole("button", { name: "Retry failed work" });
  await retry.waitFor();
  await shot("partial-failure");

  respond(pages);
  await click(retry);
  await page.getByText(/next · accepted · 2\/2 accepted/).waitFor();
  const [accepted] = await inspect(([activation]) => activation?.result === "accepted");
  assert.equal(accepted?.items?.filter((item) => item.task).length, 2);
  await shot("recovered");
});

test("cancel a waiting Activation without advancing a competing Wait", async (t) => {
  const context = searches(t);
  const { start, configure, file, get, read, inspect, cli } = context;
  const hold = { kind: "wait", condition: "issue-unblocked", intervalSeconds: 5 };
  configure({ ...pipelines, blocked: { ...dev, items: [hold, ...dev.items] } }, {}, undefined, {
    next: waiting,
    once: rule,
  });
  writeFileSync(file("unknown"), "");
  const source = await start();
  const blocked = await get("queue", "blocked", "app#2", "--workspace", source.workspace);
  const [activation] = await inspect(
    ([pending, once]) => pending?.poll?.result === "empty" && once?.result === "empty",
  );
  assert.ok(activation);

  const { page, click, shot } = await record(t, "activation-cancel");
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Triggers and Activations").click();
  await click(page.getByText(/once · empty/));
  await click(page.getByText(`next · pending search · Source Run ${activation.sourceRun}`));
  await page.getByText("Waiting · last result: empty", { exact: false }).waitFor();
  await shot("waiting");

  await click(page.getByRole("button", { name: "Cancel Activation" }));
  await page.getByText(/next · cancelled/).waitFor();
  assert.equal((await read("triggers")).activations[0].result, "cancelled");
  assert.equal((await read("show", blocked.id)).status, "wait");
  await shot("cancelled");
});
