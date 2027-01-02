import { vi } from "vitest";

export function waitFor<T>(check: () => T, { timeout = 5000, interval = 20 } = {}) {
  return vi.waitFor(check, { timeout, interval });
}
