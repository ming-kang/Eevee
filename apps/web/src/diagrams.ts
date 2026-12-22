export type Drawing = { readonly src: string } | { readonly error: string };

const CACHE_LIMIT = 64;
const drawings = new Map<string, { look: string; drawing: Drawing }>();
const listeners = new Set<() => void>();
const requested = new Set<string>();
let version = 0;
let queue: Promise<void> = Promise.resolve();

export const drawingOf = (text: string) => drawings.get(text)?.drawing;
export const drawingsVersion = () => version;
export const hasDiagram = (source: string) =>
  /(?:^|\n)[ \t>*+\-\d.]*(?:```|~~~)[`~ \t]*mermaid\b/i.test(source);
export const isClosedFence = (raw: string) => /\n[ \t>]*(?:`{3,}|~{3,})\s*$/.test(raw);

export function showDiagramSource(fence: Element, source: boolean) {
  fence.setAttribute("data-diagram", source ? "source" : "shown");
  fence.querySelector('[data-code-action="diagram"]')?.setAttribute("aria-pressed", String(source));
}

export function subscribeDrawings(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function keepDrawing(text: string, look: string, drawing: Drawing) {
  drawings.delete(text);
  const oldest = drawings.size >= CACHE_LIMIT && drawings.keys().next().value;
  if (oldest) drawings.delete(oldest);
  drawings.set(text, { look, drawing });
  version += 1;
  for (const listener of listeners) listener();
}

export function requestDrawing(text: string, look: string) {
  const key = `${look}\0${text}`;
  if (drawings.get(text)?.look === look || requested.has(key)) return;
  requested.add(key);
  queue = queue
    .then(async () => {
      const { drawDiagram } = await import("./draw-diagram.ts");
      keepDrawing(text, look, await drawDiagram(text));
    })
    .catch(() => {})
    .finally(() => {
      requested.delete(key);
    });
}
