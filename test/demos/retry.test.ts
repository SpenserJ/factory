import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pausedTask } from "./record.ts";

test("stop and retry a simulated Step", async (t) => {
  const { page, click, shot, workspace } = await pausedTask(t, "retry");
  await click(page.getByRole("button", { name: "Start" }));
  await click(page.getByRole("button", { name: "Full path" }));
  await click(page.getByText("implement: running"));
  await click(page.getByRole("button", { name: "Session output" }));
  await page.getByText("Working now").waitFor();
  await shot("running");
  await click(page.getByRole("button", { name: "Stop Step" }));
  await page
    .getByRole("alert")
    .filter({ hasText: /stopped/i })
    .waitFor();
  await shot("stopped");
  writeFileSync(join(workspace, "finish"), "");
  await click(page.getByRole("button", { name: "Retry", exact: true }));
  await page.getByText("implement: done").waitFor();
  await shot("done");
});
