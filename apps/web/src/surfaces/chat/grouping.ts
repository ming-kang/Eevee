import { askQuestionId, decisionView, isDecisionGroupStep } from "./decision-model.ts";
import type { ChatRow, ProcessRow, Step, ToolStep } from "./timeline.ts";
import { isStandaloneWorkNotice, pairDispatches, visibleWorkSteps } from "./work-model.ts";

export type GroupedProcessRow = ProcessRow & { category: "work" | "decision" };

function isHiddenOnly(steps: readonly Step[]) {
  return visibleWorkSteps(steps).length === 0;
}

function makeWorkGroup(steps: Step[]): ProcessRow {
  const first = steps[0];
  return {
    kind: "process",
    category: "work",
    key: `work:${first?.key}`,
    ...(first?.entryId !== undefined ? { entryId: first.entryId } : {}),
    ...(first?.at !== undefined ? { at: first.at } : {}),
    steps,
  };
}

function makeDecisionGroup(step: Step): ProcessRow {
  return {
    kind: "process",
    category: "decision",
    key: `decision:${step.key}`,
    ...(step.entryId !== undefined ? { entryId: step.entryId } : {}),
    ...(step.at !== undefined ? { at: step.at } : {}),
    steps: [step],
  };
}

export function groupConversationRows(rows: readonly ChatRow[]): ChatRow[] {
  const out: ChatRow[] = [];
  let run: Step[] = [];
  let lastDecisionQuestion: string | undefined;

  const flushRun = () => {
    if (!run.length) return;
    out.push(makeWorkGroup(pairDispatches(run)));
    run = [];
    lastDecisionQuestion = undefined;
  };

  for (const row of rows) {
    if (row.kind !== "process") {
      flushRun();
      out.push(row);
      lastDecisionQuestion = undefined;
      continue;
    }
    for (const step of row.steps) {
      if (step.kind === "tool" && isDecisionGroupStep(step)) {
        const view = decisionView(step);
        const qKey = view.questionId ? String(view.questionId) : undefined;
        if (!isHiddenOnly(run)) {
          flushRun();
          out.push(makeDecisionGroup(step));
          lastDecisionQuestion = qKey;
          continue;
        }
        const prev = out.at(-1);
        if (
          qKey &&
          qKey === lastDecisionQuestion &&
          prev?.kind === "process" &&
          prev.category === "decision"
        ) {
          const withdraw = step.name === "withdraw_question";
          prev.steps = withdraw ? [step, ...prev.steps, ...run] : [...prev.steps, ...run, step];
          run = [];
          continue;
        }
        const group = makeDecisionGroup(step);
        group.steps = [step, ...run];
        run = [];
        out.push(group);
        lastDecisionQuestion = qKey;
        continue;
      }
      if (isStandaloneWorkNotice(step)) {
        flushRun();
        out.push(step);
        lastDecisionQuestion = undefined;
        continue;
      }
      run.push(step);
    }
  }
  flushRun();
  return out;
}

export function rebuildToolCalls(rows: readonly ChatRow[]) {
  const calls = new Map<string, { row: number; step: number }>();
  rows.forEach((row, r) => {
    if (row.kind !== "process") return;
    row.steps.forEach((step, s) => {
      if (step.kind === "tool") calls.set(step.callId, { row: r, step: s });
    });
  });
  return calls;
}

export function prepareSemanticRows(rows: readonly ChatRow[]): ChatRow[] {
  const grouped = groupConversationRows(rows);
  const askByQuestion = new Map<string, number | undefined>();
  const askIndexByQuestion = new Map<string, number>();
  for (const row of grouped) {
    if (row.kind !== "process") continue;
    for (const step of row.steps) {
      if (step.kind !== "tool" || step.name !== "ask_user") continue;
      if (row.category !== "decision") continue;
      const id = askQuestionId(step);
      if (id && !askByQuestion.has(id)) {
        askByQuestion.set(id, step.resultId ?? step.entryId);
        askIndexByQuestion.set(id, grouped.indexOf(row));
      }
    }
  }
  if (!askByQuestion.size) return grouped;
  const answersByQuestion = new Map<string, readonly string[]>();
  for (const row of grouped) {
    if (row.kind === "notice" && row.source === "answered" && row.questionId && row.answers) {
      answersByQuestion.set(row.questionId, row.answers);
    }
  }
  return grouped.map((row, index): ChatRow => {
    if (row.kind === "process" && row.category === "decision") {
      const step = row.steps.find(
        (item): item is ToolStep => item.kind === "tool" && item.name === "ask_user",
      );
      const id = step ? askQuestionId(step) : undefined;
      const answers = id ? answersByQuestion.get(id) : undefined;
      return answers && !row.answers ? { ...row, answers } : row;
    }
    if (row.kind !== "notice" || row.source !== "answered" || !row.questionId) return row;
    if (!askByQuestion.has(row.questionId)) return row;
    const askResultId = askByQuestion.get(row.questionId);
    const decisionIndex = askIndexByQuestion.get(row.questionId);
    const adjacent =
      decisionIndex !== undefined &&
      grouped
        .slice(Math.min(index, decisionIndex) + 1, Math.max(index, decisionIndex))
        .every(
          (between) =>
            between.kind === "process" &&
            between.category !== "decision" &&
            visibleWorkSteps(between.steps).length === 0,
        );
    if (
      row.hasAskCard &&
      row.askResultId === askResultId &&
      Boolean(row.redundantAnswered) === adjacent
    )
      return row;
    return {
      ...row,
      hasAskCard: true,
      ...(askResultId !== undefined ? { askResultId } : {}),
      ...(adjacent ? { redundantAnswered: true } : {}),
    };
  });
}

export function reconcileProcessRows(
  next: readonly ChatRow[],
  previous: readonly ChatRow[],
): ChatRow[] {
  const prevByKey = new Map<string, ProcessRow>();
  for (const row of previous) if (row.kind === "process") prevByKey.set(row.key, row);
  return next.map((row) => {
    if (row.kind !== "process") return row;
    const prev = prevByKey.get(row.key);
    if (
      prev &&
      prev.category === row.category &&
      prev.answers === row.answers &&
      prev.steps.length === row.steps.length &&
      prev.steps.every((step, index) => step === row.steps[index])
    ) {
      return prev;
    }
    return row;
  });
}
