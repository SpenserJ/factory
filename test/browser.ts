import { after, type TestContext } from "node:test";
import { chromium, type Browser, type BrowserContextOptions } from "playwright";

let browser: Promise<Browser> | undefined;
after(async () => (await browser)?.close());

export async function browserContext(t: TestContext, options?: BrowserContextOptions) {
  browser ??= chromium.launch({ channel: process.env.CHROME_CHANNEL });
  const context = await (await browser).newContext(options);
  t.after(() => context.close());
  return context;
}
