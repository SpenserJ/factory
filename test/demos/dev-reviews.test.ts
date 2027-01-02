import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { dev, fixture } from "../fixture.ts";
import { record } from "./record.ts";

for (const retry of [false, true]) {
  test(retry ? "retry a missing review decision" : "wait for both independent reviews", async (t) => {
    const { read, adopt, configure, cli } = fixture(t);
    const { workspace } = adopt();
    const put = (file: string, value = "") => writeFileSync(join(workspace, file), value);
    const steps = ["my-code-review", "code-review"].map((name) => ({ kind: "step", name, prompt: `/${name}` }));
    configure({
      dev: {
        ...dev,
        items: [
          ...dev.items,
          { kind: "parallel", steps },
          { kind: "step", name: "address-review", prompt: "/address-review" },
        ],
      },
    });
    put("dev-reviews");
    put("finish");
    const { id } = JSON.parse((await cli("queue", "--paused", "dev", "app#42", "--workspace", workspace)).stdout);
    const show = () => read("show", id);
    const { page, click, shot } = await record(t, retry ? "review-retry" : "reviews");
    await page.goto((await cli("open", "--print")).stdout.trim());
    await click(page.getByText("Run 1: paused"));
    await click(page.getByRole("button", { name: "Start" }));
    await click(page.getByText("Run 1: running"));
    const step = (name: string) => page.getByRole("button", { name, exact: true });
    await step("my-code-review: running").waitFor();
    await step("code-review: running").waitFor();
    await shot("parallel");
    put("my-code-review", "[]");
    await step("my-code-review: done").waitFor();
    await step("address-review: pending").waitFor();
    if (!retry) await shot("waiting");
    const decision = "- code-review:F1 accept: Added a guard against duplicate orders.";
    put("decisions", retry ? "None" : decision);
    put(
      "code-review",
      JSON.stringify([
        {
          id: "F1",
          severity: "High",
          rank: 1,
          category: "Logic",
          title: "Duplicate orders",
          location: { surface: "Checkout" },
          body: "A second click submits twice.",
          recommendation: { action: "keep", reason: "Avoid duplicate orders" },
        },
      ]),
    );
    if (retry) {
      await page.getByRole("alert").filter({ hasText: "Missing decisions: code-review:F1" }).waitFor();
      await shot("missing");
      put("decisions", decision);
      await click(page.getByRole("button", { name: "Retry", exact: true }));
    }
    if (retry) await click(page.getByText("Run 1: done"));
    await step("address-review: done").waitFor();
    await page.locator(".pane").getByText(decision.slice(2), { exact: false }).last().scrollIntoViewIfNeeded();
    assert.equal((await show()).status, "done");
    await shot("decision");
  });
}
