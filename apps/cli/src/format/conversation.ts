import {
  type ConversationViewPayload,
  type EntryRecordPayload,
  extractContentText,
  extractContentToolCalls,
  parseConversationView,
  parseToolResultDiagnostics,
  type RunFailureSummary,
} from "@eevee/protocol";

export function isAssistantEntry(entry: EntryRecordPayload): boolean {
  if (entry.kind === "pi.assistant") return true;
  return Array.isArray(entry.model) && entry.model.some((message) => message.role === "assistant");
}

export function extractAssistantEntryText(entry: EntryRecordPayload): string {
  if (!Array.isArray(entry.model)) return "";
  const parts: string[] = [];
  for (const message of entry.model) {
    if (message.role !== "assistant") continue;
    const text = extractContentText(message.content);
    if (text.length > 0) parts.push(text);
  }
  return parts.join("\n");
}

function formatRunFailureLine(failure: RunFailureSummary): string {
  return failure.detail
    ? `[runFailure] ${failure.reason}: ${failure.detail}`
    : `[runFailure] ${failure.reason}`;
}

export function failureKey(failure: RunFailureSummary | undefined): string | undefined {
  if (failure === undefined) return undefined;
  return `${failure.reason}\0${failure.detail ?? ""}`;
}

export type ConversationWatchRendererOptions = {
  readonly writeError?: (text: string) => void;
  readonly initialEntryIds?: ReadonlySet<number>;
  readonly suppressInitialRunFailure?: boolean;
  readonly emitRunFailures?: boolean;
  readonly showUserMessages?: boolean;
};

export class ConversationWatchRenderer {
  readonly #write: (text: string) => void;
  readonly #writeError: (text: string) => void;
  readonly #renderedEntryIds: Set<number>;
  readonly #emitRunFailures: boolean;
  readonly #showUserMessages: boolean;
  #suppressInitialRunFailure: boolean;
  #livePrefix = "";
  #liveAttempt: number | undefined;
  #lastRunFailureKey: string | undefined;

  constructor(write: (text: string) => void, options: ConversationWatchRendererOptions = {}) {
    this.#write = write;
    this.#writeError = options.writeError ?? write;
    this.#renderedEntryIds = new Set(options.initialEntryIds);
    this.#suppressInitialRunFailure = options.suppressInitialRunFailure ?? false;
    this.#emitRunFailures = options.emitRunFailures ?? true;
    this.#showUserMessages = options.showUserMessages ?? true;
  }

  onSnapshot(view: ConversationViewPayload): void {
    this.#applyView(view, true);
  }

  onPatch(view: ConversationViewPayload): void {
    this.#applyView(view, false);
  }

  onFailed(message: string): void {
    this.#flushOpenLiveLine();
    this.#writeError(`[failed] ${message}\n`);
  }

  onEnd(): void {
    this.#flushOpenLiveLine();
  }

  #applyView(view: ConversationViewPayload, isSnapshot: boolean): void {
    for (const entry of view.entries) {
      if (this.#renderedEntryIds.has(entry.id)) continue;
      this.#renderedEntryIds.add(entry.id);

      if (isAssistantEntry(entry)) {
        this.#renderAssistantEntry(entry);
      } else {
        this.#renderNonAssistantEntry(entry);
      }
    }

    const parsed = parseConversationView(view);
    const { live } = parsed;

    if (live.busy) {
      this.#lastRunFailureKey = undefined;
      this.#suppressInitialRunFailure = false;
    }

    if (live.partialText.length > 0) {
      if (
        live.attempt !== undefined &&
        this.#liveAttempt !== undefined &&
        live.attempt !== this.#liveAttempt
      ) {
        this.#flushOpenLiveLine();
      }
      this.#liveAttempt = live.attempt;

      if (this.#livePrefix.length === 0) {
        this.#write(`[assistant] ${live.partialText}`);
        this.#livePrefix = live.partialText;
      } else if (live.partialText.startsWith(this.#livePrefix)) {
        const delta = live.partialText.slice(this.#livePrefix.length);
        if (delta.length > 0) {
          this.#write(delta);
          this.#livePrefix = live.partialText;
        }
      } else {
        this.#write(`\n[assistant] ${live.partialText}`);
        this.#livePrefix = live.partialText;
      }
    } else if (this.#livePrefix.length > 0) {
      this.#flushOpenLiveLine();
    }

    if (!live.busy) {
      const nextKey = failureKey(live.runFailure);
      if (isSnapshot && this.#suppressInitialRunFailure) {
        this.#lastRunFailureKey = nextKey;
        this.#suppressInitialRunFailure = false;
      } else if (
        this.#emitRunFailures &&
        live.runFailure !== undefined &&
        nextKey !== this.#lastRunFailureKey
      ) {
        this.#flushOpenLiveLine();
        this.#lastRunFailureKey = nextKey;
        this.#writeError(`${formatRunFailureLine(live.runFailure)}\n`);
      }
    }
  }

  #renderAssistantEntry(entry: EntryRecordPayload): void {
    const text = extractAssistantEntryText(entry);
    if (this.#livePrefix.length > 0) {
      if (text.startsWith(this.#livePrefix)) {
        const remaining = text.slice(this.#livePrefix.length);
        if (remaining.length > 0) this.#write(remaining);
        this.#write("\n");
      } else {
        this.#write("\n");
        if (text.length > 0) this.#write(`[assistant] ${text}\n`);
      }
      this.#livePrefix = "";
      this.#liveAttempt = undefined;
    } else if (text.length > 0) {
      this.#write(`[assistant] ${text}\n`);
    }

    if (!Array.isArray(entry.model)) return;
    for (const message of entry.model) {
      if (message.role !== "assistant") continue;
      for (const call of extractContentToolCalls(message.content)) {
        this.#write(`[toolCall] ${call.name}(${JSON.stringify(call.arguments)})\n`);
      }
      if (this.#emitRunFailures && message.stopReason === "error") {
        const errMessage = message.errorMessage || "Model generation failed";
        this.#writeError(`[error] ${errMessage}\n`);
      } else if (this.#emitRunFailures && message.stopReason === "aborted") {
        this.#writeError("[aborted] Run was aborted\n");
      }
    }
  }

  #renderNonAssistantEntry(entry: EntryRecordPayload): void {
    if (entry.kind === "pi.system") return;
    if (entry.kind === "pi.compaction") {
      this.#flushOpenLiveLine();
      this.#write("[compaction] Context summarized\n");
      return;
    }

    const lines: string[] = [];
    if (entry.kind === "pi.reset") {
      lines.push("[reset]");
    }
    let isToolResultEntry = entry.kind === "pi.tool-result" || entry.kind === "pi.toolResult";
    if (Array.isArray(entry.model)) {
      for (const message of entry.model) {
        if (message.role === "user") {
          const text = extractContentText(message.content).trim();
          if (text.length === 0) continue;
          const isNotice = entry.kind === "eevee.notice";
          if (!isNotice && !this.#showUserMessages) continue;
          lines.push(`[${isNotice ? "notice" : "user"}] ${text}`);
        } else if (message.role === "toolResult") {
          isToolResultEntry = true;
          const toolName = message.toolName ?? "tool";
          const errTag = message.isError === true ? " error" : "";
          const text = extractContentText(message.content).trim();
          lines.push(`[toolResult:${toolName}${errTag}] ${text}`);
        }
      }
    }
    if (isToolResultEntry) {
      const diagnostics = parseToolResultDiagnostics(entry.data);
      if (diagnostics !== undefined) {
        for (const diagnostic of diagnostics) {
          lines.push(`[diagnostic:${diagnostic.severity}] ${diagnostic.message}`);
        }
      }
    }

    if (lines.length > 0) {
      this.#flushOpenLiveLine();
      for (const line of lines) {
        this.#write(`${line}\n`);
      }
    }
  }

  #flushOpenLiveLine(): void {
    if (this.#livePrefix.length > 0) {
      this.#write("\n");
      this.#livePrefix = "";
    }
    this.#liveAttempt = undefined;
  }
}
