import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { browserContext } from "./browser.ts";
import { dev, fixture } from "./fixture.ts";

test("only one connected tab receives each live alert and clicking selects All", async (t) => {
  const { cli, adopt, configure } = fixture(t);
  configure({ dev, planning: dev });
  await cli("queue", "--paused", "planning", "app#1");
  const context = await browserContext(t);
  const alerts: string[] = [];
  await context.exposeFunction("recordAlert", (title: string) => alerts.push(title));
  await context.addInitScript(() => {
    Object.assign(window, {
      Notification: class {
        static permission = "granted";
        constructor(title: string, options?: NotificationOptions) {
          Reflect.get(window, "recordAlert")(options ? JSON.stringify(options) : title);
          Object.assign(window, { lastAlert: this });
        }
        close() {}
      },
    });
  });
  const first = await context.newPage();
  const second = await context.newPage();
  for (const page of [first, second]) {
    page.setDefaultTimeout(5000);
    await page.goto((await cli("open", "--print")).stdout.trim());
    await page.getByText("Alerts on").waitFor();
    await page.getByRole("button", { name: /Planning · 0/ }).click();
  }
  const arrive = async (n: number, mode: string) => {
    const { workspace } = adopt();
    if (mode === "gate")
      writeFileSync(
        join(workspace, "draft"),
        JSON.stringify({
          items: [
            { id: "post", target: { kind: "jira-comment", locator: "APP-12" }, content: "Private", why: "Context" },
          ],
        }),
      );
    writeFileSync(join(workspace, "finish"), mode);
    await cli("queue", "dev", `app#${n}`, "--workspace", workspace);
    await second.getByRole("button", { name: new RegExp(`All · ${n - 1}`) }).waitFor();
  };
  await arrive(2, "native");
  await first.evaluate(() => Reflect.get(window, "lastAlert").onclick());
  await first.getByText("Plan release").waitFor();
  await arrive(3, "gate");
  await arrive(4, "blocked");
  await first.close();
  await arrive(5, "failed");
  const stopped = adopt().workspace;
  const { id } = JSON.parse((await cli("queue", "dev", "app#6", "--workspace", stopped)).stdout);
  await second.getByText("1 running", { exact: true }).waitFor();
  await cli("stop-step", id);
  await second.getByRole("button", { name: /All · 5/ }).waitFor();
  await second.reload();
  await second.getByText("Alerts on").waitFor();
  await second.getByRole("button", { name: /All · 5/ }).waitFor();
  assert.deepEqual(alerts, ["Question: 3", "Gate: 1", "Failure: 1"]);
});
