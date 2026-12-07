import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { I18nProvider } from "./i18n.tsx";
import { ToastHost } from "./toast.tsx";
import "./style.css";

const root = document.getElementById("root");
if (root !== null)
  createRoot(root).render(
    <I18nProvider>
      <App />
      <ToastHost />
    </I18nProvider>,
  );
