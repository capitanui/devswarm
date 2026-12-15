import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./shell/tokens.css";
import "./styles.css";
import "./shell/shell.css";
import "./graph/graph.css";
import "./run/run.css";
import "./work/work.css";
import "./inbox/inbox.css";
import "./settings/settings.css";
import "./settings/automation.css";
import "./settings/workflowCanvas.css";
import { initDensity, initTheme } from "./shell/theme";

// A link whose address is written by an agent or comes from a tracker opens only when it is a web or mail
// address (or one of this app's own): never script or data, whatever the component that rendered it.
const SAFE_LINK = new Set(["http:", "https:", "mailto:", "blob:"]);
const guardLink = (e: MouseEvent) => {
  const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (a instanceof HTMLAnchorElement && !SAFE_LINK.has(a.protocol)) {
    e.preventDefault();
    e.stopPropagation();
  }
};
document.addEventListener("click", guardLink, true);
document.addEventListener("auxclick", guardLink, true);

// Before the first paint, so the page does not flash the other theme.
initTheme();
initDensity();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
