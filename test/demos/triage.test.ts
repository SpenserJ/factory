import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserContext } from "../browser.ts";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

test("mixed Pipelines keep drafts, link earlier Handoffs and show recorded Step diffs", async (t) => {
  const { cli, configure, adopt } = fixture(t);
  configure({
    dev,
    planning: dev,
    "cheap-test": dev,
    review: {
      ...dev,
      items: [{ kind: "step", name: "prepare", prompt: "/prepare" }, ...dev.items],
    },
  });
  for (const [index, [pipeline, mode]] of [
    ["dev", "failed"],
    ["planning", "blocked"],
    ["cheap-test", ""],
    ["dev"],
    ["review", "native"],
  ].entries()) {
    const { workspace } = adopt();
    if (pipeline === "review") {
      writeFileSync(join(workspace, "diff"), "");
      // Only the second Step asks the Question.
      writeFileSync(join(workspace, "finish"), "");
      writeFileSync(join(workspace, "ask-implement"), "");
    } else if (mode !== undefined) writeFileSync(join(workspace, "finish"), mode);
    await cli("queue", pipeline!, `app#${index + 1}`, "--workspace", workspace);
  }
  await cli("queue", "--paused", "dev", "app#6", "--workspace", adopt().workspace);
  const { page, click, shot } = await record(t, "triage");
  await page.clock.setFixedTime(new Date(Date.now() + 12 * 60000));
  await page.goto((await cli("open", "--print")).stdout.trim());
  const button = (name: RegExp) => page.getByRole("button", { name });
  await button(/^All · 3.*oldest 12m/).waitFor();
  await button(/^Cheap-test · 0/).waitFor();
  for (const group of ["Running", "Waiting", "Done", "Quick", "Read, then decide", "Needs thought"])
    await page.getByRole("heading", { name: `${group} · 1` }).waitFor();
  await shot("queue");
  await page.getByLabel("Notes", { exact: true }).fill("Keep this draft");
  await click(button(/^Dev · 1/));
  assert.equal(await page.getByLabel("Notes", { exact: true }).isVisible(), false);
  await button(/^Retry$/).waitFor();
  await click(button(/^Context$/));
  await page.getByText("Retry starts a fresh Session.").waitFor();
  await shot("quick-retry");
  await click(button(/^Review · 1/));
  assert.equal(await page.getByLabel("Notes", { exact: true }).inputValue(), "Keep this draft");
  await click(
    page
      .getByRole("article")
      .filter({ hasText: "review · example/app#5" })
      .getByRole("button", { name: "Earlier decisions" }),
  );
  await click(page.getByRole("link", { name: "prepare" }));
  const step = page.getByRole("listitem").filter({ hasText: "prepare: done" });
  await click(step.getByText("Full Handoff", { exact: true }));
  await click(step.getByText("Diff (2)"));
  await step.getByText("new value").waitFor();
  await step.getByText("-old +new", { exact: true }).waitFor();
  await shot("handoff-diff");
});

test("a live Question notification returns to All", async (t) => {
  const { cli, configure, adopt } = fixture(t);
  configure({ dev, planning: dev });
  await cli("queue", "--paused", "planning", "app#1", "--workspace", adopt().workspace);
  const { page, click, shot } = await record(t, "alerts");
  await page.addInitScript(() => {
    class DemoNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      private readonly button = document.createElement("button");
      constructor(title: string) {
        this.button.textContent = title;
        Object.assign(this.button.style, {
          position: "fixed",
          right: "24px",
          top: "24px",
          zIndex: "2147483647",
          padding: "16px 24px",
          borderRadius: "12px",
          background: "#111827",
          color: "white",
          boxShadow: "0 8px 24px #0006",
        });
        this.button.onclick = () => this.onclick?.();
        document.body.append(this.button);
      }
      close() {
        this.button.remove();
      }
    }
    Object.assign(window, { Notification: DemoNotification });
  });
  await page.goto((await cli("open", "--print")).stdout.trim());
  await click(page.getByRole("button", { name: /^Planning · 0/ }));
  await page.getByText("Alerts on").waitFor();
  await shot("alerts-ready");
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), "native");
  await cli("queue", "dev", "app#2", "--workspace", workspace);
  const alert = page.getByRole("button", { name: "Question: 3" });
  await alert.waitFor();
  await page.getByRole("button", { name: /^All · 1/, pressed: false }).waitFor();
  await shot("question-alert");
  await click(alert);
  await page.getByRole("button", { name: /^All · 1/, pressed: true }).waitFor();
  await page.getByText("Plan release").waitFor();
  await shot("all-questions");
});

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
  await second.getByRole("heading", { name: "Running · 1" }).waitFor();
  await cli("stop-step", id);
  await second.getByRole("button", { name: /All · 5/ }).waitFor();
  await second.reload();
  await second.getByText("Alerts on").waitFor();
  await second.getByRole("button", { name: /All · 5/ }).waitFor();
  assert.deepEqual(alerts, ["Question: 3", "Gate: 1", "Failure: 1"]);
});
