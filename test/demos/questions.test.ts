import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixture } from "../fixture.ts";
import { record } from "./record.ts";

async function question(t: TestContext, mode: "exchange" | "foreign-ask") {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), mode);
  await cli("queue", "dev", "example/app#42", "--workspace", workspace);
  const demo = await record(t, `question-${mode}`);
  await demo.page.route("**/sources/*/issue/**", (route) =>
    route.fulfill({
      json: {
        access: "available",
        checkedAt: Date.now(),
        title: "Plan the Friday release",
        url: "https://github.com/example/app/issues/42",
        description: "Confirm the release window after checks pass.",
      },
    }),
  );
  await demo.page.goto((await cli("open", "--print")).stdout.trim());
  await demo.page.getByRole("heading", { name: "Plan release" }).waitFor();
  return demo;
}

test("review earlier Session history and jump to the follow-up reply", async (t) => {
  const { page, click, shot } = await question(t, "exchange");
  await click(page.getByText("Conversation", { exact: true }));
  await click(page.getByRole("button", { name: "Tool activity" }));
  await page.getByText("Inspect", { exact: true }).waitFor();
  await shot("initial");
  const reply = page.getByRole("textbox", { name: "Reply" });
  await reply.fill("Yes");
  await click(page.getByText("Preview reply"));
  await page.getByText(/^Task: .*Run .*Step: .*Question:/).waitFor();
  await shot("preview");
  await click(page.getByText("Edit", { exact: true }));
  assert.equal(await reply.inputValue(), "Yes");
  await reply.fill("Yes\nin full");
  await click(page.getByText("Preview reply"));
  assert.equal(await page.locator(".question pre").filter({ hasText: "in full" }).innerText(), "Yes\nin full");
  await shot("edited");
  await click(page.getByText("Send reply"));
  await page.getByRole("heading", { name: "Next" }).waitFor();
  await click(page.getByText("Conversation", { exact: true }));
  await page.getByText(/Yes\s+in full/).waitFor();
  await shot("follow-up");
  await click(page.getByRole("button", { name: "Earlier Session history" }));
  await page.getByText("Plan release").waitFor();
  assert.equal(
    await page
      .locator(".question")
      .getByText(/Unrelated/)
      .count(),
    0,
  );
  await shot("history");
  await click(page.getByRole("button", { name: "Jump to reply" }));
  const reason = page.getByRole("textbox", { name: "Reason" });
  assert.ok(await reason.evaluate((field) => field === document.activeElement));
  await reason.fill("The release checks passed.");
  await shot("reply");
});

test("preview a reply without borrowing another Session's context", async (t) => {
  const { page, click, shot } = await question(t, "foreign-ask");
  await click(page.getByText("Conversation", { exact: true }));
  await page.getByText("Recent context unavailable").waitFor();
  assert.equal(
    await page
      .locator(".question")
      .getByText(/Inspect|Unrelated|Working now/)
      .count(),
    0,
  );
  await shot("unavailable");
  const reply = page.getByRole("textbox", { name: "Reply" });
  await click(reply);
  await reply.fill("Hold until Friday.");
  await shot("draft");
  await click(page.getByText("Preview reply"));
  await page.locator("pre").filter({ hasText: "Hold until Friday." }).waitFor();
  assert.ok(await page.getByText("Send reply").isEnabled());
  await shot("preview");
  await page.route("**/answer/**", (route) => route.fulfill({ status: 503, json: "Temporarily unavailable" }), {
    times: 1,
  });
  await click(page.getByText("Send reply"));
  await page.getByText("Temporarily unavailable").waitFor();
  await shot("failed");
  await click(page.getByText("Open Task", { exact: true }));
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Temporarily unavailable").waitFor();
  assert.equal(await dialog.locator("pre").filter({ hasText: "Hold until Friday." }).innerText(), "Hold until Friday.");
  await shot("retained");
});
