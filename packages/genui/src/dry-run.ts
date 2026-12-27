import type { Clash } from "./catalog.ts";
import { compile } from "./compile.ts";
import type { Misreads } from "./interpreter.ts";
import { type Host, type Rendered, Renderer, type RenderOptions } from "./render.ts";
import { createStateStore } from "./state.ts";
import { placeholderTicket, unknownTicket } from "./ticket.ts";

export type Checked = Pick<Rendered, "shown" | "diagnostics"> & {
  /** False when something is wrong, even if the user misses nothing. */
  readonly sound: boolean;
};

/**
 * Renders with the values of every Ticket unknown, so both sides of a condition on one are checked.
 * That also puts things side by side that never are, so a clash counts only if a known Ticket leads
 * to it too. What it finds is advice for the author; only a real run decides what the user sees.
 */
export function check(
  source: string,
  { catalog, replacements }: Pick<RenderOptions, "catalog" | "replacements"> = {},
): Checked {
  const program = compile(source);
  const prepare = (useTicket: Host["useTicket"], clash: Clash, misreads?: Misreads) => {
    const host = { useTicket, draft() {}, open() {}, copy() {} };
    const options = { state: createStateStore(), host, catalog, replacements };
    return new Renderer(program, options, clash, misreads);
  };
  let certain: Set<string> | undefined;
  const clash: Clash = (id) => {
    if (!certain) {
      const found = new Set<string>();
      prepare(placeholderTicket, (other) => {
        found.add(other);
        return false;
      }).render();
      certain = found;
    }
    return certain.has(id);
  };
  const checking = prepare(unknownTicket, clash, "report");
  const { shown, diagnostics } = checking.render();
  if (shown === "whole") return { shown, sound: true, diagnostics };
  // The page goes on without the field, so only a run that does too tells what is left to see.
  const seen = checking.vm.misread.size
    ? prepare(unknownTicket, clash, "ignore").render().shown
    : shown;
  return { shown: seen, sound: false, diagnostics };
}
