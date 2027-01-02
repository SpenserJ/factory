import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defined, cronMatch, scheduled, type Activation } from "@factory/shared";
import { home } from "@factory/shared/local";
import { z } from "zod";
import { holdsClaim } from "./claims.ts";
import { waitUntil } from "./scheduler.ts";
import { replace } from "./replace.ts";

const path = join(home, "schedules.json");
const cursor = z.strictObject({ cron: z.string(), timeZone: z.string(), nextCheck: z.int() });
const state = z.strictObject({
  schedules: z.record(z.string(), cursor),
  activations: z.array(scheduled),
});

export function createSchedules(signal: AbortSignal, refresh: () => void) {
  const data = state.parse(
    existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { schedules: {}, activations: [] },
  );
  const { schedules, activations } = data;
  let timer: { controller: AbortController; at: number } | undefined;

  function pending(name: string) {
    return activations.find((a) => a.trigger === name && a.result === "pending");
  }

  function save(a?: Activation) {
    if (a && a.result !== "pending") {
      let finished = 0;
      for (let i = activations.length - 1; i >= 0; i--) {
        const entry = defined(activations[i]);
        if (entry.trigger !== a.trigger || entry.result === "pending" || entry.items?.some(holdsClaim)) continue;
        if (++finished > 100) activations.splice(i, 1);
      }
    }
    // The poll can settle before the timer callback runs for a coincident tick.
    if (a?.rule.selection && a.result !== "pending") {
      const cursor = schedules[a.trigger];
      const now = Date.now();
      if (cursor && cursor.nextCheck <= now) cursor.nextCheck = cronMatch(cursor.cron, cursor.timeZone, now, "next");
    }
    replace(path, JSON.stringify(data));
  }

  function update(
    rules: Record<string, Activation["rule"]>,
    fire: (name: string, at: number) => z.infer<typeof scheduled>,
  ) {
    const now = Date.now();
    const before = activations.length;
    let next = Infinity;
    let changed = false;
    for (const name of Object.keys(schedules)) {
      const rule = rules[name];
      if (!rule || rule.enabled === false || !("cron" in rule.source)) {
        delete schedules[name];
        changed = true;
      }
    }
    for (const [name, { source, enabled }] of Object.entries(rules)) {
      if (enabled === false || !("cron" in source)) continue;
      const { cron, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = source;
      let current = schedules[name];
      if (!current || current.cron !== cron || current.timeZone !== timeZone) {
        current = { cron, timeZone, nextCheck: cronMatch(cron, timeZone, now, "next") };
        schedules[name] = current;
        changed = true;
      } else if (current.nextCheck <= now) {
        const active = pending(name);
        // A batch keeps its overdue deadline until it settles. A wait consumes ticks without polling.
        if (active && !active.rule.selection) continue;
        if (!active) activations.push(fire(name, cronMatch(cron, timeZone, now, "latest")));
        current.nextCheck = cronMatch(cron, timeZone, now, "next");
        changed = true;
      }
      next = Math.min(next, current.nextCheck);
    }
    // Commit the occurrence and its successor together before handing work to a Pool.
    if (changed) save();
    if (next !== timer?.at) {
      timer?.controller.abort();
      timer = undefined;
      if (next !== Infinity && !signal.aborted) {
        timer = { controller: new AbortController(), at: next };
        const wake = AbortSignal.any([signal, timer.controller.signal]);
        void waitUntil(wake, next).then(
          () => {
            if (wake.aborted) return;
            timer = undefined;
            refresh();
          },
          (error) => {
            if (!wake.aborted) console.error(error);
          },
        );
      }
    }
    return activations.length !== before;
  }
  return { schedules, activations, pending, save, update };
}
