import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import type { TodayRequest } from "./today-view.tsx";

export type ReadingPlace = {
  selection?: BoardSelection;
  expanded: boolean;
  inspectorClosed: boolean;
  surface: "sidebar" | "center" | "inspector";
  tab: "document" | "board";
  fileFocus?: FileFocus;
  documentId: string | null;
  today?: TodayRequest | null;
};

const readers = [
  ".router .transcript",
  ".board-list",
  ".ticket-sheet-scroll",
  ".worker-site .transcript",
  ".today-view .scroll",
];

export function readingPosition(place: ReadingPlace) {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  const panels = readers.flatMap((selector) => {
    const node = document.querySelector<HTMLElement>(selector);
    if (!node?.clientHeight) return [];
    const within = active && node.contains(active);
    return [{ selector, top: node.scrollTop, focus: within ? active.textContent : undefined }];
  });
  return {
    place,
    restore() {
      let pending = panels;
      let tries = 0;
      function restore() {
        pending = pending.filter(({ selector, top, focus }) => {
          const node = document.querySelector<HTMLElement>(selector);
          if (!node?.clientHeight) return true;
          node.scrollTop = top;
          if (focus && !active?.isConnected) {
            const target = Array.from(node.querySelectorAll("button,a")).find(
              (button) => button.textContent === focus,
            );
            if (target instanceof HTMLElement) target.focus({ preventScroll: true });
            else return true;
          }
          return node.scrollTop + 1 < top;
        });
        if (active?.isConnected) active.focus({ preventScroll: true });
        if (pending.length && ++tries < 30) requestAnimationFrame(restore);
      }
      requestAnimationFrame(restore);
    },
  };
}

export type ReadingPosition = ReturnType<typeof readingPosition>;
