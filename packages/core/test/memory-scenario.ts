import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import type { ContextEdit, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type { NoticeData, TicketReportNoticeData } from "@eevee/protocol";
import { DATE_ANCHOR_ENTRY_KIND, NOTICE_ENTRY_KIND, ROUTER_RETRY_ENTRY_KIND } from "../src/docs.ts";
import { ticketReportContent, ticketReportHeading } from "../src/notice.ts";

export const T1 = "tk-aaaa1111";
export const T2 = "tk-bbbb2222";
export const T3 = "tk-cccc3333";
export const T4 = "tk-dddd4444";
export const T5 = "tk-eeee5555";

export const NOTES_ONLY_WORD = "量子退火";

export const at = (day: number, hour: number, minute: number): number =>
  new Date(2026, 11, day, hour, minute).getTime();

type AssistantBlock = AssistantMessage["content"][number];

export function pagerOf(entries: readonly EntryRecord[], pageSize = 7) {
  return async (minEntryId: number, cursor: Cursor | undefined) => {
    const offset = cursor === undefined ? minEntryId - 1 : Number(cursor.offset);
    const items = entries.slice(offset, offset + pageSize);
    const next: Cursor | undefined =
      offset + pageSize < entries.length ? { offset: offset + pageSize } : undefined;
    return next === undefined ? { items } : { items, next };
  };
}

export class EntryLog {
  readonly entries: EntryRecord[] = [];
  #time = at(1, 9, 0);

  #append(entry: Omit<EntryRecord, "id" | "conversationId">): EntryRecord {
    const record = { id: this.entries.length + 1, conversationId: 1, ...entry } as EntryRecord;
    this.entries.push(record);
    return record;
  }

  #at(time: number | undefined): number {
    this.#time = time ?? this.#time + 60_000;
    return this.#time;
  }

  user(content: UserMessage["content"], time?: number): EntryRecord {
    return this.#append({
      kind: "pi.user",
      model: [{ role: "user", content, timestamp: this.#at(time) }],
    });
  }

  assistant(
    content: readonly (string | AssistantBlock)[],
    options: { time?: number; stopReason?: AssistantMessage["stopReason"] } = {},
  ): EntryRecord {
    const blocks = content.map((block) =>
      typeof block === "string" ? ({ type: "text", text: block } as const) : block,
    );
    const message: AssistantMessage = {
      role: "assistant",
      content: blocks,
      api: "faux",
      provider: "faux",
      model: "faux",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason:
        options.stopReason ??
        (blocks.some((block) => block.type === "toolCall") ? "toolUse" : "stop"),
      timestamp: this.#at(options.time),
    } as AssistantMessage;
    return this.#append({ kind: "pi.assistant", model: [message] });
  }

  tool(name: string, args: Record<string, unknown> = {}): AssistantBlock {
    return {
      type: "toolCall",
      id: `call-${this.entries.length + 1}`,
      name,
      arguments: args,
    } as AssistantBlock;
  }

  toolResult(text = "ok"): EntryRecord {
    return this.#append({
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "call",
          toolName: "tool",
          content: [{ type: "text", text }],
          isError: false,
          timestamp: this.#at(undefined),
        } as Message,
      ],
      data: { diagnostics: [] },
    });
  }

  toolTurn(text: string | undefined, tools: readonly string[], time?: number): EntryRecord {
    const entry = this.assistant(
      [...(text === undefined ? [] : [text]), ...tools.map((name) => this.tool(name))],
      time === undefined ? {} : { time },
    );
    for (const _ of tools) this.toolResult();
    return entry;
  }

  notice(content: UserMessage["content"], data: NoticeData, time?: number): EntryRecord {
    return this.#append({
      kind: NOTICE_ENTRY_KIND,
      model: [{ role: "user", content, timestamp: this.#at(time) }],
      data: data as unknown as EntryRecord["data"],
    });
  }

  reports(
    items: readonly (Omit<TicketReportNoticeData, "type" | "conversationId"> & {
      readonly body: string;
      readonly conversationId?: number;
    })[],
    time?: number,
  ): EntryRecord {
    const reports = items.map(({ body: _, conversationId, ...report }, index) => ({
      type: "ticket_report" as const,
      conversationId: conversationId ?? 10 + index,
      ...report,
    }));
    const parts = items.map((item, index) => {
      const report = reports[index] as TicketReportNoticeData;
      return `${ticketReportHeading(report)}\n\n${item.body}`;
    });
    const [first] = reports;
    return this.notice(
      ticketReportContent(parts),
      reports.length === 1 && first !== undefined ? first : { type: "ticket_reports", reports },
      time,
    );
  }

  report(ticketId: string, status: TicketReportNoticeData["status"], body: string, time?: number) {
    return this.reports([{ ticketId, status, body }], time);
  }

  inboxAnswered(text: string, inboxId: string, ticketId?: string, time?: number): EntryRecord {
    return this.notice(
      text,
      {
        type: "inbox_answered",
        inboxId,
        kind: "question",
        ...(ticketId === undefined ? {} : { ticketId }),
      },
      time,
    );
  }

  dateAnchor(date: string, time?: number): EntryRecord {
    return this.#append({
      kind: DATE_ANCHOR_ENTRY_KIND,
      model: [{ role: "user", content: `[Date: ${date}]`, timestamp: this.#at(time) }],
      data: { date, timeZone: "UTC" },
    });
  }

  compaction(head: number, summary = "summary"): EntryRecord {
    return this.#append({
      kind: "pi.compaction",
      head: head as EntryId,
      model: [{ role: "user", content: summary, timestamp: this.#at(undefined) }],
      data: { reason: "threshold" },
    });
  }

  reset(): EntryRecord {
    const id = this.entries.length + 1;
    return this.#append({ kind: "pi.reset", head: id as EntryId });
  }

  retry(
    edits: readonly (
      | { target: number; action: "omit" }
      | {
          target: number;
          action: "replace";
          messages: Message[];
        }
    )[],
  ): EntryRecord {
    return this.#append({ kind: ROUTER_RETRY_ENTRY_KIND, edits: edits as readonly ContextEdit[] });
  }

  taskNotification(): EntryRecord {
    return this.#append({
      kind: "eevee.task-notification",
      model: [{ role: "user", content: "task done", timestamp: this.#at(undefined) }],
    });
  }
}

export type ScenarioLeaf = {
  readonly source: "user" | "assistant" | "inbox" | "report";
  readonly text: string;
  readonly ticketIds?: readonly string[];
};

export function paperScenario(): { log: EntryLog; expected: ScenarioLeaf[]; trailing: string } {
  const log = new EntryLog();
  const expected: ScenarioLeaf[] = [];
  const leaf = (source: ScenarioLeaf["source"], text: string, ticketIds: string[] = []) =>
    expected.push({ source, text, ticketIds });

  const u0 = "最近在写高负载无线资源调度的论文，不太想用强化学习，训练成本太高。";
  log.user(u0, at(1, 9, 12));
  leaf("user", u0);
  log.assistant(["我先看下你之前的想法笔记。", log.tool("read", { path: "notes.md" })]);
  log.toolResult(`notes.md: 也许可以试试${NOTES_ONLY_WORD}。`);
  const a1 = "可以先试 Lyapunov 优化，控制开销低，实验上重点对比不同负载下的平均时延。";
  log.assistant([a1]);
  leaf("assistant", `我先看下你之前的想法笔记。\n\n${a1}`);
  const u2 = "行，那就先按这个方向把仿真环境搭起来。";
  log.user(u2);
  leaf("user", u2);
  const a3 = `我建一张 Ticket ${T1} 让 Worker 搭环境并做冒烟验证。`;
  log.toolTurn(a3, ["ticket"]);
  leaf("assistant", a3, [T1]);
  const r4 = "已用 Python 3.12 + SimPy 搭好仿真环境，入口 `simulation/main.py`，冒烟测试通过。";
  log.report(T1, "review", r4);
  leaf("report", `${ticketReportHeading({ ticketId: T1, status: "review" })}\n\n${r4}`, [T1]);
  const u5 = "今天先把不同负载下的平均时延实验跑出来。";
  log.user(u5);
  leaf("user", u5);
  log.toolTurn(undefined, ["ticket"]);
  log.assistant(["", log.tool("ticket")], { stopReason: "toolUse" });
  log.toolResult();
  const r6 = "缺少用于对比的 MaxWeight 基线算法，无法继续。";
  log.report(T2, "blocked", r6);
  leaf("report", `${ticketReportHeading({ ticketId: T2, status: "blocked" })}\n\n${r6}`, [T2]);
  const a7 = `${T2} 缺 MaxWeight 基线卡住了，我先开 ${T3} 补齐，完成后再继续 ${T2}。`;
  log.toolTurn(a7, ["ticket", "ticket", "ticket"]);
  leaf("assistant", a7, [T2, T3]);
  const r8 = "已实现 MaxWeight 并通过单测，代码在 `algorithms/max_weight.py`。";
  log.report(T3, "review", r8);
  leaf("report", `${ticketReportHeading({ ticketId: T3, status: "review" })}\n\n${r8}`, [T3]);
  log.toolTurn(undefined, ["ticket", "ticket"]);
  const r9 = "实验跑完，5 档负载、30 个随机种子，结果在 `results/exp01/latency.csv`。";
  log.report(T2, "review", r9, at(1, 17, 30));
  leaf("report", `${ticketReportHeading({ ticketId: T2, status: "review" })}\n\n${r9}`, [T2]);

  log.dateAnchor("2026-12-02", at(2, 9, 2));
  const u10 =
    "昨天那个实验的数据，帮我画张适合双栏论文的时延对比图。\n统一用 Times New Roman、不要网格，不同算法用不同标记。\n我去开个会，有拿不准的地方发 Inbox 问我。";
  log.user(u10, at(2, 9, 3));
  leaf("user", u10);
  log.toolTurn(undefined, ["memory", "ticket", "ticket"]);
  const r11 = "已生成初稿 `figures/latency.pdf`。";
  log.report(T4, "review", r11);
  leaf("report", `${ticketReportHeading({ ticketId: T4, status: "review" })}\n\n${r11}`, [T4]);
  log.toolTurn(undefined, ["read", "ticket"]);
  const r12 = "已改为 Times New Roman，图例移至右上角并重新导出。";
  log.report(T4, "review", r12);
  leaf("report", `${ticketReportHeading({ ticketId: T4, status: "review" })}\n\n${r12}`, [T4]);
  log.toolTurn(undefined, ["read"]);
  const a13 = "字体和版式已经符合要求，横轴单位拿不准，发 Inbox 问你。";
  log.toolTurn(a13, ["ask_user"]);
  leaf("assistant", a13);
  const i14 = `The user answered your question about Ticket ${T4}:\n1. 时延对比图的横轴用秒还是毫秒？\n   Answer: 用毫秒，顺便把 y 轴上限固定在 120ms。`;
  log.inboxAnswered(i14, "inb-1", T4);
  leaf("inbox", i14, [T4]);
  log.toolTurn(undefined, ["ticket"]);
  const r15 = "横轴已改为毫秒，y 轴上限设为 120ms，重新导出 `figures/latency.pdf`。";
  log.report(T4, "review", r15);
  leaf("report", `${ticketReportHeading({ ticketId: T4, status: "review" })}\n\n${r15}`, [T4]);
  log.toolTurn(undefined, ["read"]);
  const a16 = "图改好了，横轴毫秒、y 轴上限 120ms，你看下能不能放进论文？";
  log.assistant([a16]);
  leaf("assistant", a16);
  const u17 = "可以，直接插进实验结果章节吧。";
  log.user(u17);
  leaf("user", u17);
  log.toolTurn(undefined, ["read", "edit", "bash"]);
  const trailing = "已作为 Figure 3 插入 `paper/experiments.tex`，编译通过。";
  log.assistant([trailing]);
  return { log, expected, trailing };
}
