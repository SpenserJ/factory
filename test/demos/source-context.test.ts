import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { fixture } from "../fixture.ts";
import { record } from "./record.ts";

test("distinguish same-titled Tasks and expand their source", async (t) => {
  const { cli } = fixture(t);
  await cli("queue", "--paused", "dev", "one/app#7");
  await cli("queue", "--paused", "dev", "two/app#7");
  const { page, click, shot } = await record(t, "source-identity");
  await page.route("**/sources/*/issue/**", (route) => {
    const owner = route.request().url().includes("/one/") ? "one" : "two";
    return route.fulfill({
      json: {
        access: "available",
        checkedAt: Date.now(),
        title: "Improve exports",
        url: `https://github.com/${owner}/app/issues/7`,
        description: `${owner === "one" ? "Add CSV exports." : "Add PDF exports."}\nKeep existing reports working.\nInclude a download action.`,
      },
    });
  });
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("Improve exports").first().waitFor();
  await shot("queue");
  await click(page.getByText("dev · two/app#7"));
  const first = page.getByRole("dialog");
  await first.getByText("Add PDF exports. Keep existing reports working.").waitFor();
  await click(page.getByText("Back to queue"));
  await click(page.getByText("dev · one/app#7"));
  await first.getByText("Add CSV exports. Keep existing reports working.").waitFor();
  assert.equal(
    await first.getByRole("link", { name: "Improve exports" }).getAttribute("href"),
    "https://github.com/one/app/issues/7",
  );
  await click(first.getByRole("button", { name: "Show source" }));
  await first.getByText(/Include a download action/).waitFor();
  await shot("expanded");
});

test("review source changes and retry a stale source", async (t) => {
  const { cli, adopt } = fixture(t);
  const { workspace } = adopt();
  writeFileSync(join(workspace, "finish"), "native");
  await cli("queue", "dev", "example/app#42", "--workspace", workspace);
  const { page, click, shot } = await record(t, "source-refresh");
  let state: "original" | "changed" | "stale" = "original";
  await page.route("**/sources/*/issue/**", (route) =>
    route.fulfill({
      json:
        state === "stale"
          ? { access: "stale", checkedAt: Date.now() }
          : {
              access: "available",
              checkedAt: Date.now(),
              title: "Improve exports",
              url: "https://github.com/example/app/issues/42",
              description: state === "original" ? "Export reports as CSV." : "Export reports as CSV and PDF.",
            },
    }),
  );
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByRole("heading", { name: "Plan release" }).waitFor();
  await page.getByText("Export reports as CSV.", { exact: true }).waitFor();
  await shot("original");
  state = "changed";
  await click(page.getByRole("button", { name: "Open Task" }));
  await page.getByText("Source changed").waitFor();
  assert.equal(await page.getByText("Export reports as CSV.", { exact: true }).count(), 1);
  await shot("changes-offered");
  await click(page.getByRole("button", { name: "Show changes" }));
  await page.getByText("Export reports as CSV and PDF.").waitFor();
  state = "stale";
  await click(page.getByRole("button", { name: "Back to queue" }));
  await page.getByText(/Stale · last checked/).waitFor();
  assert.equal(await page.getByText("Export reports as CSV and PDF.").count(), 1);
  await shot("stale");
  state = "changed";
  await click(page.getByRole("button", { name: "Retry source" }));
  await page.getByText(/Stale · last checked/).waitFor({ state: "hidden" });
  await page.getByText("Export reports as CSV and PDF.").waitFor();
  await shot("recovered");
});
