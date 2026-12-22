import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { watchForUpdates } from "./app-update.ts";
import { I18nProvider } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { ToastHost } from "./toast.tsx";
import "./style.css";

watchForUpdates();

const root = document.getElementById("root");
if (root !== null)
  createRoot(root).render(
    <I18nProvider>
      <PanelBoundary>
        <App />
      </PanelBoundary>
      <ToastHost />
    </I18nProvider>,
  );
