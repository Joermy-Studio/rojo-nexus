import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ToastProvider } from "./lib/toast";
import { NexusProvider } from "./lib/store";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");

createRoot(root).render(
  <StrictMode>
    <ToastProvider>
      <NexusProvider>
        <App />
      </NexusProvider>
    </ToastProvider>
  </StrictMode>,
);
