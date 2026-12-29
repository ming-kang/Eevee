import type { MouseEvent } from "react";

const OWN_CLICKS =
  "a, input, select, textarea, label, summary, button:not([data-row-pick]), .genui-image-frame, .genui-plot, [data-selectable]";

export function picksContainer({ target, currentTarget }: MouseEvent) {
  return target instanceof Element && target.closest(OWN_CLICKS) === currentTarget;
}
