import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { client } from "./client.ts";
import { Tasks } from "./tasks.tsx";
import "./style.css";
import { defined } from "@factory/shared";

createRoot(defined(document.getElementById("root"))).render(
  <QueryClientProvider client={client}>
    <Tasks />
  </QueryClientProvider>,
);
