import { useState } from "react";
import { useLocale } from "../../i18n.ts";
import { DisclosureArrow } from "../../ui/DisclosureArrow.tsx";
import { ScrollFade } from "../../ui/ScrollFade.tsx";
import { labels } from "./labels.ts";
import { thoughtsModel } from "./thoughts-model.ts";
import type { Step } from "./timeline.ts";
import "./thoughts.css";

export function Thoughts({ steps }: { steps: readonly Step[] }) {
  const t = labels[useLocale()];
  const [open, setOpen] = useState(false);
  const { streaming, text } = thoughtsModel(steps);
  if (!text) {
    return streaming ? (
      <div className="ct-thinking" role="status">
        {t.thinkingActive}
      </div>
    ) : null;
  }
  return (
    <div className="ct-fold ct-thoughts">
      {!streaming && (
        <button
          type="button"
          className="ct-toggle"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <DisclosureArrow />
          Thoughts
        </button>
      )}
      {(streaming || open) && (
        <div className="ct-fold-body">
          <ScrollFade label="Thoughts" followTail={streaming} onRead={() => setOpen(true)}>
            <div className="ct-thoughts-text">{text}</div>
          </ScrollFade>
        </div>
      )}
    </div>
  );
}
