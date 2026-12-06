import { createRoot } from "react-dom/client";

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(
    <main>
      <h1>Eevee</h1>
      <p>The new workbench is coming in Phase 3.</p>
    </main>,
  );
}
