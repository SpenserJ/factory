import assert from "node:assert/strict";
import test from "node:test";
import { activityClock } from "../daemon/activity.ts";

test("only active Session silence flags a stall, cleared by activity or a reply", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const minute = 60000;
  const flags: boolean[] = [];
  const clock = activityClock((stalled) => flags.push(stalled));
  t.mock.timers.tick(14 * minute);
  clock.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
  t.mock.timers.tick(14 * minute);
  clock.update({ sessionUpdate: "session_info_update" });
  assert.deepEqual(flags, []);
  t.mock.timers.tick(minute);
  clock.update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
  assert.deepEqual(flags, [true, false]);
  clock.pause();
  t.mock.timers.tick(30 * minute);
  clock.reply();
  t.mock.timers.tick(15 * minute - 1);
  assert.deepEqual(flags, [true, false]);
  t.mock.timers.tick(1);
  assert.deepEqual(flags, [true, false, true]);
});
