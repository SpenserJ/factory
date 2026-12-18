import type { SessionNotification } from "@agentclientprotocol/sdk";

export function activityClock(change: (stalled: boolean) => void) {
  let stalled = false;
  let timer: NodeJS.Timeout | undefined;
  function reset() {
    clearTimeout(timer);
    if (stalled) change(false);
    stalled = false;
    timer = setTimeout(() => {
      stalled = true;
      change(true);
    }, 15 * 60000);
  }
  reset();
  return {
    pause() {
      clearTimeout(timer);
      timer = undefined;
      stalled = false;
    },
    reply: reset,
    update(event: SessionNotification["update"]) {
      if (!timer) return;
      switch (event.sessionUpdate) {
        case "agent_message_chunk":
        case "agent_thought_chunk":
          if (event.content.type === "text" && !event.content.text) return;
          reset();
          break;
        case "tool_call":
        case "tool_call_update":
        case "plan":
          reset();
      }
    },
  };
}
