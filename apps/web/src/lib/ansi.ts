export type AnsiColor =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "rgb"; readonly css: string };

export type AnsiStyle = {
  readonly fg?: AnsiColor;
  readonly bg?: AnsiColor;
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly strike?: boolean;
};

export type AnsiSpan = {
  readonly text: string;
  readonly style: AnsiStyle;
};

const NAMED_COLORS = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
] as const;

const BRIGHT_COLORS = [
  "bright-black",
  "bright-red",
  "bright-green",
  "bright-yellow",
  "bright-blue",
  "bright-magenta",
  "bright-cyan",
  "bright-white",
] as const;

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function color256(code: number): AnsiColor | undefined {
  if (!Number.isInteger(code) || code < 0 || code > 255) return undefined;
  if (code < 8) return { kind: "named", name: NAMED_COLORS[code] ?? "white" };
  if (code < 16) return { kind: "named", name: BRIGHT_COLORS[code - 8] ?? "bright-white" };
  if (code < 232) {
    const idx = code - 16;
    const r = CUBE_LEVELS[Math.floor(idx / 36)] ?? 0;
    const g = CUBE_LEVELS[Math.floor((idx % 36) / 6)] ?? 0;
    const b = CUBE_LEVELS[idx % 6] ?? 0;
    return { kind: "rgb", css: `rgb(${r} ${g} ${b})` };
  }
  const gray = 8 + (code - 232) * 10;
  return { kind: "rgb", css: `rgb(${gray} ${gray} ${gray})` };
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function applySgrCodes(prev: AnsiStyle, params: readonly number[]): AnsiStyle {
  if (params.length === 0) return {};
  let next: {
    fg?: AnsiColor;
    bg?: AnsiColor;
    bold?: boolean;
    dim?: boolean;
    italic?: boolean;
    underline?: boolean;
    strike?: boolean;
  } = { ...prev };

  for (let i = 0; i < params.length; i += 1) {
    const code = params[i] ?? 0;
    if (code === 0) {
      next = {};
    } else if (code === 1) {
      next.bold = true;
    } else if (code === 2) {
      next.dim = true;
    } else if (code === 3) {
      next.italic = true;
    } else if (code === 4) {
      next.underline = true;
    } else if (code === 9) {
      next.strike = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code === 29) {
      delete next.strike;
    } else if (code >= 30 && code <= 37) {
      next.fg = { kind: "named", name: NAMED_COLORS[code - 30] ?? "white" };
    } else if (code === 39) {
      delete next.fg;
    } else if (code >= 40 && code <= 47) {
      next.bg = { kind: "named", name: NAMED_COLORS[code - 40] ?? "black" };
    } else if (code === 49) {
      delete next.bg;
    } else if (code >= 90 && code <= 97) {
      next.fg = { kind: "named", name: BRIGHT_COLORS[code - 90] ?? "bright-white" };
    } else if (code >= 100 && code <= 107) {
      next.bg = { kind: "named", name: BRIGHT_COLORS[code - 100] ?? "bright-black" };
    } else if (code === 38 || code === 48) {
      const target = code === 38 ? "fg" : "bg";
      const mode = params[i + 1];
      if (mode === 5 && i + 2 < params.length) {
        const parsed = color256(params[i + 2] ?? -1);
        if (parsed) next[target] = parsed;
        i += 2;
      } else if (mode === 2 && i + 4 < params.length) {
        const r = clampByte(params[i + 2] ?? 0);
        const g = clampByte(params[i + 3] ?? 0);
        const b = clampByte(params[i + 4] ?? 0);
        next[target] = { kind: "rgb", css: `rgb(${r} ${g} ${b})` };
        i += 4;
      }
    }
  }

  return next;
}

function sameColor(a: AnsiColor | undefined, b: AnsiColor | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === "named" ? a.name === (b as typeof a).name : a.css === (b as typeof a).css;
}

function sameStyle(a: AnsiStyle, b: AnsiStyle): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.dim) === Boolean(b.dim) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    Boolean(a.strike) === Boolean(b.strike) &&
    sameColor(a.fg, b.fg) &&
    sameColor(a.bg, b.bg)
  );
}

// Collapse bare CR progress redraws (e.g. spinners/progress bars) while preserving CRLF line breaks.
export function resolveCarriageReturns(input: string): string {
  if (!input.includes("\r")) return input;
  const lines = input.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const lastCr = line.lastIndexOf("\r");
    if (lastCr !== -1) {
      const after = line.slice(lastCr + 1);
      if (after.length > 0) {
        lines[i] = after;
      } else {
        const parts = line.split("\r").filter((part) => part.length > 0);
        lines[i] = parts[parts.length - 1] ?? "";
      }
    }
  }
  return lines.join("\n");
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
// Matches CSI sequences (ESC [ ... final) and OSC sequences (ESC ] ... BEL/ST).
const ESCAPE_PATTERN = new RegExp(
  `${ESC}(?:\\[([0-9:;?]*)([A-Za-z])|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
  "g",
);

export function parseAnsi(raw: string): AnsiSpan[] {
  if (!raw) return [];
  const text = resolveCarriageReturns(raw);
  if (!text.includes("\u001b")) {
    return [{ text, style: {} }];
  }

  const out: AnsiSpan[] = [];
  let style: AnsiStyle = {};
  let cursor = 0;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const last = out[out.length - 1];
    if (last && sameStyle(last.style, style)) {
      out[out.length - 1] = { text: last.text + chunk, style: last.style };
    } else {
      out.push({ text: chunk, style });
    }
  };

  ESCAPE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null = ESCAPE_PATTERN.exec(text);
  while (match !== null) {
    if (match.index > cursor) {
      pushText(text.slice(cursor, match.index));
    }
    const rawParams = match[1];
    const finalByte = match[2];
    if (finalByte === "m" && rawParams !== undefined) {
      const params =
        rawParams === ""
          ? [0]
          : rawParams
              .split(/[;:]/)
              .map((part) => (part === "" ? 0 : Number.parseInt(part, 10)))
              .filter((n) => Number.isFinite(n));
      style = applySgrCodes(style, params);
    }
    cursor = match.index + match[0].length;
    match = ESCAPE_PATTERN.exec(text);
  }

  if (cursor < text.length) {
    pushText(text.slice(cursor));
  }

  return out;
}

export function stripAnsi(raw: string): string {
  const normalized = resolveCarriageReturns(raw);
  if (!normalized.includes("\u001b")) return normalized;
  return normalized.replace(ESCAPE_PATTERN, "");
}
