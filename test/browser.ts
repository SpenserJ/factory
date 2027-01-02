import { afterAll, type TestContext } from "vitest";
import { chromium, type Browser, type BrowserContextOptions } from "playwright";

let browser: Promise<Browser> | undefined;
afterAll(async () => (await browser)?.close());

export async function browserContext(t: TestContext, options?: BrowserContextOptions) {
  browser ??= chromium.launch({ channel: process.env.CHROME_CHANNEL });
  const context = await (await browser).newContext(options);
  t.onTestFinished(() => context.close());
  return context;
}
