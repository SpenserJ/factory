import { useEffect, useState } from "react";
import { client, refresh } from "./client.ts";
import { appendOutput } from "./output.ts";

function permission() {
  return typeof Notification === "function" ? Notification.permission : "unsupported";
}

export function Alerts({ openAll }: { openAll: () => void }) {
  const [access, setAccess] = useState(permission);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const enabled = access === "granted" && !error;
  useEffect(() => {
    const update = () => setAccess(permission());
    window.addEventListener("focus", update);
    const controller = new AbortController();
    if (navigator.permissions && permission() !== "unsupported") {
      void navigator.permissions.query({ name: "notifications" }).then(
        (status) => {
          status.addEventListener("change", update, { signal: controller.signal });
        },
        () => {
          // Browsers without a notifications permission descriptor still update on focus.
          update();
        },
      );
    }
    const events = new EventSource(enabled ? "/events?alerts=1" : "/events");
    events.onerror = () => setConnected(false);
    events.onmessage = (event) => {
      if (event.data === "connected") {
        setConnected(true);
        void client.invalidateQueries();
      } else if (event.data === "changed") void refresh();
      else void appendOutput(JSON.parse(event.data)).catch(refresh);
    };
    events.addEventListener("alert", (event) => {
      const { kind, count } = JSON.parse(event.data);
      try {
        const alert = new Notification(`${kind}: ${count}`);
        alert.onerror = () => setError("Delivery failed");
        alert.onclick = () => {
          window.focus();
          openAll();
          alert.close();
        };
      } catch (err) {
        setError(String(err));
      }
    });
    return () => {
      controller.abort();
      events.close();
      window.removeEventListener("focus", update);
      setConnected(false);
    };
  }, [enabled, openAll]);
  if (!connected) return <span>Alerts unavailable: disconnected</span>;
  if (enabled) return <span>Alerts on</span>;
  return (
    <span>
      Alerts unavailable: {error || (access === "default" ? "permission required" : access)}{" "}
      {access === "default" && (
        <button
          type="button"
          onClick={() => Notification.requestPermission().then(setAccess, (err) => setError(String(err)))}
        >
          Enable alerts
        </button>
      )}
      {error && (
        <button type="button" onClick={() => setError("")}>
          Retry alerts
        </button>
      )}
    </span>
  );
}
