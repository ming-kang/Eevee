import "./styles/fonts.css";
import "./styles/base.css";
import "./styles/ui.css";
import "./styles/fields.css";
import "./styles/shell.css";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("Missing WebUI root");
createRoot(root).render(<App />);
