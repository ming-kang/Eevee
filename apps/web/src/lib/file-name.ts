const WIDE =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\u3000-\u303e\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u;
const ZERO_WIDTH = /[\u0300-\u036f\ufe00-\ufe0f\u200d]/u;

function charWidth(ch: string) {
  if (ZERO_WIDTH.test(ch)) return 0;
  return WIDE.test(ch) ? 2 : 1;
}

function cols(text: string) {
  let n = 0;
  for (const ch of text) n += charWidth(ch);
  return n;
}

function takeTail(text: string, budget: number) {
  const chars = Array.from(text);
  let used = 0;
  let start = chars.length;
  while (start > 0) {
    const ch = chars[start - 1];
    if (ch === undefined) break;
    const next = used + charWidth(ch);
    if (next > budget) break;
    used = next;
    start--;
  }
  return chars.slice(start).join("");
}

const MAX_TAIL_COLS = 10;
const MIN_CORE_COLS = 5;
const MIN_HEAD_COLS = 3;

export function fileNameParts(name: string): { head: string; tail: string } {
  if (!name) return { head: name, tail: "" };
  const extMatch = /(\.[^./\\\s]{1,10})$/.exec(name);
  const matchedExt = extMatch?.[1] ?? "";
  const ext = extMatch && extMatch.index > 0 ? matchedExt : "";
  const stem = ext ? name.slice(0, -ext.length) : name;
  const id = /(?:[-_\s]+\d+|\d+)$/.exec(stem)?.[0] ?? "";
  const prefix = id ? stem.slice(0, -id.length) : stem;
  const core = id + ext;
  const coreCols = cols(core);

  let tail = core;
  if (core && coreCols > MAX_TAIL_COLS) {
    tail = takeTail(core, MAX_TAIL_COLS);
  } else if (!core) {
    tail = cols(name) > 12 ? takeTail(name, Math.min(MAX_TAIL_COLS, 8)) : "";
  } else if (coreCols < MIN_CORE_COLS && prefix) {
    const extraBudget = Math.min(MAX_TAIL_COLS - coreCols, cols(prefix) - MIN_HEAD_COLS);
    if (extraBudget > 0) {
      const raw = takeTail(prefix, extraBudget);
      const sep = Math.max(
        raw.lastIndexOf("-"),
        raw.lastIndexOf("_"),
        raw.lastIndexOf("."),
        raw.lastIndexOf(" "),
      );
      let add = raw;
      if (sep > 0) {
        const candidate = raw.slice(sep);
        const rest = name.slice(0, name.length - tail.length - candidate.length);
        if (cols(candidate + tail) >= MIN_CORE_COLS && cols(rest) >= MIN_HEAD_COLS) add = candidate;
      }
      tail = add + tail;
    }
  }

  const head = name.slice(0, name.length - tail.length);
  if (!tail || !head || cols(head) < 1) return { head: name, tail: "" };
  return { head, tail };
}
