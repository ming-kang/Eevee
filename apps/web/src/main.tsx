import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { watchForUpdates } from "./app-update.ts";
import { I18nProvider } from "./i18n.tsx";
import { enableKeyboardScroll } from "./keyboard-scroll.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { enableScrollbars } from "./scrollbars.ts";
import { ToastHost } from "./toast-host.tsx";
import { TooltipHost } from "./tooltip.tsx";
import "./style.css";

watchForUpdates();
enableKeyboardScroll();
enableScrollbars(document);

const root = document.getElementById("root");
if (root !== null)
  createRoot(root).render(
    <I18nProvider>
      <PanelBoundary>
        <App />
      </PanelBoundary>
      <ToastHost />
      <TooltipHost />
    </I18nProvider>,
  );
