import { renameSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { Locator } from "playwright";
import { browserContext } from "../browser.ts";
import { fixture } from "../fixture.ts";

function presentation() {
  const cursor = document.createElement("div");
  cursor.id = "demo-cursor";
  cursor.setAttribute("aria-hidden", "true");
  Object.assign(cursor.style, {
    position: "fixed",
    pointerEvents: "none",
    zIndex: "2147483647",
    left: "-18px",
    top: "-18px",
    width: "36px",
    height: "36px",
    borderRadius: "50%",
    background: "rgba(245, 158, 11, 0.3)",
    boxShadow: "inset 0 0 0 2px #b45309",
    opacity: "0",
    transform: `translate(${innerWidth / 2}px, ${innerHeight / 2}px)`,
    transition: "transform 650ms ease-in-out, opacity 150ms",
  });
  const arrow = document.createElement("div");
  Object.assign(arrow.style, {
    position: "absolute",
    left: "18px",
    top: "18px",
    width: "16px",
    height: "22px",
    background: "#111827",
    clipPath: "polygon(0 0, 100% 63%, 58% 63%, 82% 92%, 61% 100%, 37% 70%, 0 95%)",
  });
  cursor.append(arrow);
  addEventListener("DOMContentLoaded", () => document.body.append(cursor));
  // Mask before paint on every navigation, without changing the value submitted by Start.
  const redact = () => {
    for (const input of document.querySelectorAll<HTMLInputElement>('input[name="workspace"]'))
      input.style.color = "transparent";
    for (const label of document.querySelectorAll("article .details > details > section > div:first-child")) {
      const replacement = "Workspace: example/app at synthetic revision";
      if (label.textContent !== replacement) label.textContent = replacement;
    }
  };
  new MutationObserver(redact).observe(document, { childList: true, subtree: true, characterData: true });
  addEventListener("mousemove", (event) => {
    cursor.style.transform = `translate(${event.clientX}px, ${event.clientY}px)`;
    cursor.style.opacity = "1";
  });
  addEventListener("mousedown", () => {
    cursor.style.background = "rgba(245, 158, 11, 0.65)";
    cursor.style.boxShadow = "inset 0 0 0 3px #92400e, 0 0 0 8px rgba(245, 158, 11, 0.3)";
  });
  addEventListener("mouseup", () => {
    cursor.style.opacity = "0";
    cursor.style.background = "rgba(245, 158, 11, 0.3)";
    cursor.style.boxShadow = "inset 0 0 0 2px #b45309";
  });
}

export async function record(t: TestContext, name: string) {
  const output = process.env.FACTORY_DEMO_DIR;
  const size = { width: 1280, height: 800 };
  const context = await browserContext(t, { viewport: size, recordVideo: output ? { dir: output, size } : undefined });
  const page = await context.newPage();
  if (output) t.after(async () => renameSync(await page.video()!.path(), join(output, `${name}.webm`)));
  page.setDefaultTimeout(15000);
  if (output) await page.addInitScript(presentation);
  async function click(target: Locator, position?: { x: number; y: number }) {
    if (!output) return target.click({ position });
    await target.hover({ position });
    await wait(1000);
    await target.click({ position, delay: 450 });
    await wait(200);
  }
  async function shot(state: string) {
    if (!output) return;
    await page.screenshot({ path: join(output, `${name}-${state}.png`), fullPage: true });
    await wait(1500); // Hold the state long enough to read in the recording.
  }
  return { page, click, shot };
}

export async function pausedTask(t: TestContext, name: string) {
  const { read, cli, adopt } = fixture(t);
  const { workspace } = adopt();
  const { id } = JSON.parse((await cli("queue", "--paused", "dev", "app#42", "--workspace", workspace)).stdout);
  const { page, click, shot } = await record(t, name);
  await page.goto((await cli("open", "--print")).stdout.trim());
  await page.getByText("dev · example/app#42", { exact: true }).waitFor();
  return { page, click, shot, workspace, show: () => read("show", id) };
}
