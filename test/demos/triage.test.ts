import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";
import { defined } from "../../shared/defined.ts";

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
    await cli("queue", defined(pipeline), `app#${index + 1}`, "--workspace", workspace);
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
  await click(button(/^Open Task$/));
  await click(button(/^prepare: done$/));
  const step = page.locator(".pane");
  await step.getByText("Handoff", { exact: true }).waitFor();
  await click(step.getByText("Diff", { exact: true }));
  await step.getByText("new value").waitFor();
  await step.getByText("-old", { exact: true }).waitFor();
  await step.getByText("+new", { exact: true }).waitFor();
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
