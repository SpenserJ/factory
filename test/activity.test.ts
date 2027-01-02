import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { activityClock } from "../daemon/activity.ts";

test("only active Session silence flags a stall, cleared by activity or a reply", (t) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  const minute = 60000;
  const flags: boolean[] = [];
  const clock = activityClock((stalled) => flags.push(stalled));
  vi.advanceTimersByTime(14 * minute);
  clock.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
  vi.advanceTimersByTime(14 * minute);
  clock.update({ sessionUpdate: "session_info_update" });
  assert.deepEqual(flags, []);
  vi.advanceTimersByTime(minute);
  clock.update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
  assert.deepEqual(flags, [true, false]);
  clock.pause();
  vi.advanceTimersByTime(30 * minute);
  clock.reply();
  vi.advanceTimersByTime(15 * minute - 1);
  assert.deepEqual(flags, [true, false]);
  vi.advanceTimersByTime(1);
  assert.deepEqual(flags, [true, false, true]);
});
