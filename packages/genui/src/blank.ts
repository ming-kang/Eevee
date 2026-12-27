import type { Catalog } from "./catalog.ts";
import { CATALOG } from "./components.ts";
import type { ViewNode } from "./render.ts";
import { FAILED_TAG, FRAGMENT, UNKNOWN_TAG } from "./values.ts";

/**
 * Nothing to read or use, as when a reply stops right after opening a Row. While one is being
 * written, an element counts as soon as it has `begun`.
 */
export function isBlank(node: ViewNode, catalog: Catalog = CATALOG, begun = false): boolean {
  if (typeof node === "string") return node.trim() === "";
  const { tag, props, children } = node;
  if (tag === FAILED_TAG || tag === UNKNOWN_TAG) return true;
  if (children.some((child) => !isBlank(child, catalog, begun))) return false;
  const spec = Object.hasOwn(catalog, tag) ? catalog[tag] : undefined;
  if (children.length === 0 && (begun || !spec)) return tag === FRAGMENT;
  if (spec?.children === "none" || props.title || props.href) return false;
  return tag === "Tabs" || !props.label;
}

export const hasGap = (node: ViewNode): boolean =>
  typeof node === "object" &&
  (node.tag === FAILED_TAG || node.tag === UNKNOWN_TAG || node.children.some(hasGap));
