import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { client } from "./client.ts";
import { Tasks } from "./tasks.tsx";
import "./style.css";

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <Tasks />
  </QueryClientProvider>,
);
