import libraryUrl from "mermaid/dist/mermaid.min.js?url";
import documentSource from "./diagram-frame.html?raw";
import { createDiagramDrawer } from "./diagram-stage.ts";

let libraryText: Promise<string> | undefined;

function loadLibrary() {
  libraryText ??= fetch(libraryUrl)
    .then((response) => {
      if (!response.ok) throw new Error("Diagram library unavailable");
      return response.text();
    })
    .catch((error: unknown) => {
      libraryText = undefined;
      throw error;
    });
  return libraryText;
}

const draw = createDiagramDrawer({
  loadLibrary,
  openStage(nonce) {
    const element = document.createElement("iframe");
    element.className = "md-diagram-stage";
    element.setAttribute("sandbox", "allow-scripts");
    element.setAttribute("aria-hidden", "true");
    element.tabIndex = -1;
    element.referrerPolicy = "no-referrer";
    element.srcdoc = documentSource.replaceAll("__NONCE__", nonce);
    const ready = new Promise<void>((resolve) => {
      element.addEventListener("load", () => resolve(), { once: true });
    });
    document.body.append(element);
    return {
      ready,
      post: (data, port) => element.contentWindow?.postMessage(data, "*", [port]),
      dispose: () => element.remove(),
    };
  },
});

export function drawDiagram(source: string, dark: boolean, signal: AbortSignal) {
  return draw(source, dark, signal);
}
