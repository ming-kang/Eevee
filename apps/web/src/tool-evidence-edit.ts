import { parseUnifiedDiff } from "./document-quote.ts";
import type { ToolStep } from "./transcript.ts";
import { asRecord, diffStats } from "./transcript-tools.ts";

export type EditLine = {
  kind: "add" | "del" | "ctx" | "meta";
  text: string;
  number?: number;
};

export type EditEvidence = {
  requested: boolean;
  lines: EditLine[];
};

type TicketReplacement = { oldText: string; newText: string };

function ticketReplacements(step: ToolStep): TicketReplacement[] | undefined {
  if (step.name !== "ticket") return;
  const { action, edits } = step.args ?? {};
  if (action !== "edit" && action !== "close") return;
  if (!Array.isArray(edits)) return action === "edit" ? [] : undefined;
  const items: TicketReplacement[] = [];
  for (const item of edits) {
    const { oldText, newText } = asRecord(item);
    if (typeof oldText === "string" && typeof newText === "string")
      items.push({ oldText, newText });
  }
  return items;
}

export const isEdit = (step: ToolStep) => {
  if (step.name === "edit") return true;
  const items = ticketReplacements(step);
  if (!items) return false;
  return step.args?.action === "edit" || items.length > 0;
};

export function ticketEditNoop(step: ToolStep): boolean {
  if (step.name !== "ticket" || step.args?.action !== "edit" || step.status !== "done")
    return false;
  const changed = asRecord(step.details).changed;
  if (typeof changed === "boolean") return !changed;
  const items = ticketReplacements(step) ?? [];
  return items.length > 0 && items.every((item) => item.oldText === item.newText);
}

function recordedFileEdit(step: ToolStep) {
  if (step.name !== "edit" || step.status !== "done") return;
  const { patch, diff } = asRecord(step.details);
  if (typeof patch === "string" && /^@@ -\d+/m.test(patch)) return { patch };
  if (typeof diff === "string" && diff) return { diff };
}

function fileLines(source: { patch?: string; diff?: string }): EditLine[] {
  if (source.patch) {
    const lines: EditLine[] = [];
    for (const line of parseUnifiedDiff(source.patch)) {
      if (line.kind === "hunk") {
        if (lines.length) lines.push({ kind: "meta", text: "…" });
      } else if (line.kind === "meta") {
        if (line.text.startsWith("\\")) lines.push(line);
      } else {
        lines.push({
          kind: line.kind,
          text: line.text,
          number: line.kind === "del" ? line.oldLine : line.newLine,
        });
      }
    }
    return lines;
  }
  return (source.diff ?? "").split("\n").map((line) => {
    const match = /^([+ -]) *(\d+) (.*)$/.exec(line);
    const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
    return match
      ? { kind, text: match[3] ?? "", number: Number(match[2]) }
      : { kind, text: line.replace(/^[+ -]/, "") };
  });
}

function splitLines(value: string): string[] {
  if (!value) return [];
  const lines = value.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function replacement(oldText: string, newText: string) {
  const before = splitLines(oldText);
  const after = splitLines(newText);
  if (oldText.endsWith("\n") !== newText.endsWith("\n")) {
    const ended = oldText.endsWith("\n") ? before : after;
    ended[ended.length - 1] += "↵";
  }
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    before.length - end > start &&
    after.length - end > start &&
    before.at(-1 - end) === after.at(-1 - end)
  )
    end++;
  const removed = before.length - start - end;
  const added = after.length - start - end;
  // Bound the common-line table even for whole-document replacements.
  const width = added + 1;
  const common =
    removed * added > 0 && removed * added <= 65_536
      ? new Uint32Array(width * (removed + 1))
      : undefined;
  if (common) {
    for (let i = removed - 1; i >= 0; i--) {
      for (let j = added - 1; j >= 0; j--) {
        const k = i * width + j;
        common[k] =
          before[start + i] === after[start + j]
            ? 1 + (common[k + width + 1] ?? 0)
            : Math.max(common[k + 1] ?? 0, common[k + width] ?? 0);
      }
    }
  }
  const kept = common?.[0] ?? 0;
  const stats = { added: added - kept, removed: removed - kept };
  function lines() {
    const rows: EditLine[] = [];
    if (!added && !removed) return rows;
    for (const text of before.slice(Math.max(0, start - 3), start))
      rows.push({ kind: "ctx", text });
    let i = 0;
    let j = 0;
    while (i < removed || j < added) {
      const k = i * width + j;
      if (common && i < removed && j < added && before[start + i] === after[start + j]) {
        rows.push({ kind: "ctx", text: before[start + i++] ?? "" });
        j++;
      } else if (
        i < removed &&
        (j >= added || !common || (common[k + width] ?? 0) >= (common[k + 1] ?? 0))
      ) {
        rows.push({ kind: "del", text: before[start + i++] ?? "" });
      } else {
        rows.push({ kind: "add", text: after[start + j++] ?? "" });
      }
    }
    for (const text of before.slice(start + removed, start + removed + 3))
      rows.push({ kind: "ctx", text });
    return rows;
  }
  return { stats, lines };
}

const statsByStep = new WeakMap<ToolStep, { added: number; removed: number }>();
const noChanges = { added: 0, removed: 0 };

export function recordedChanges(step: ToolStep) {
  if (!isEdit(step) || step.status !== "done") return noChanges;
  const cached = statsByStep.get(step);
  if (cached) return cached;
  const file = recordedFileEdit(step);
  let stats = noChanges;
  if (file) {
    stats = diffStats(file.patch ?? file.diff);
  } else if (step.name === "ticket" && !ticketEditNoop(step)) {
    let added = 0;
    let removed = 0;
    for (const { oldText, newText } of ticketReplacements(step) ?? []) {
      if (oldText.length + newText.length > 16_384) continue;
      const part = replacement(oldText, newText).stats;
      added += part.added;
      removed += part.removed;
    }
    if (added || removed) stats = { added, removed };
  }
  statsByStep.set(step, stats);
  return stats;
}

export function editEvidence(step: ToolStep): EditEvidence | undefined {
  if (!isEdit(step)) return;
  const file = recordedFileEdit(step);
  if (file) return { requested: false, lines: fileLines(file) };
  if (ticketEditNoop(step)) return { requested: false, lines: [] };
  const args = step.args ?? {};
  const edits =
    step.name === "ticket"
      ? (ticketReplacements(step) ?? [])
      : Array.isArray(args.edits)
        ? args.edits
        : [args];
  const lines: EditLine[] = [];
  let valid = false;
  for (const item of edits) {
    const { oldText, newText } = asRecord(item);
    if (typeof oldText !== "string" || typeof newText !== "string") continue;
    valid = true;
    const rows = replacement(oldText, newText).lines();
    if (lines.length && rows.length) lines.push({ kind: "meta", text: "…" });
    for (const row of rows) lines.push(row);
  }
  if (valid) return { requested: step.name === "edit" || step.status !== "done", lines };
}
