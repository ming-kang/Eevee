import library from "mermaid/dist/mermaid.min.js?url";
import documentSource from "./diagram-frame.html?raw";

let frame: HTMLIFrameElement | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let queue: Promise<unknown> = Promise.resolve();

function release() {
  frame?.remove();
  frame = undefined;
}

function draw(source: string, dark: boolean, signal: AbortSignal) {
  if (signal.aborted) return;
  clearTimeout(idle);
  return new Promise<Blob | undefined>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const send = () => frame?.contentWindow?.postMessage({ source, dark }, "*", [port2]);
    const fail = () => finish();
    const timer = setTimeout(fail, 15_000);
    function finish(image?: Blob) {
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      port1.close();
      if (!image) release();
      else idle = setTimeout(release, 10_000);
      resolve(image);
    }
    signal.addEventListener("abort", fail, { once: true });
    port1.onmessage = ({ data }) =>
      finish(
        data instanceof Blob && data.type === "image/png" && data.size < 12_000_000
          ? data
          : undefined,
      );
    if (frame) return send();
    frame = document.createElement("iframe");
    frame.className = "md-diagram-stage";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.referrerPolicy = "no-referrer";
    frame.srcdoc = documentSource
      .replaceAll("__NONCE__", crypto.randomUUID())
      .replace("__LIBRARY__", new URL(library, location.href).href);
    frame.addEventListener("load", send, { once: true });
    document.body.append(frame);
  });
}

export function drawDiagram(source: string, dark: boolean, signal: AbortSignal) {
  const next = queue.then(() => draw(source, dark, signal));
  queue = next.catch(release);
  return next;
}
