import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  lazyStream,
  type Models,
} from "@earendil-works/pi-ai";
import { PUBLIC_SUMMARY_MARKER } from "@eevee/protocol";

type Summary = { id: string; text: string; part: number; done: boolean };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function finishSummary(block: Summary, item: unknown) {
  if (
    !record(item) ||
    item.type !== "reasoning" ||
    item.id !== block.id ||
    item.redacted ||
    (item.content != null && (!Array.isArray(item.content) || item.content.length)) ||
    !Array.isArray(item.summary)
  )
    return false;
  const parts: string[] = [];
  for (const part of item.summary) {
    if (
      !record(part) ||
      part.type !== "summary_text" ||
      typeof part.text !== "string" ||
      part.redacted
    )
      return false;
    parts.push(part.text);
  }
  const text = parts.join("\n\n");
  if (!text || (text !== block.text && `${text}\n\n` !== block.text)) return false;
  block.text = text;
  block.done = true;
  return true;
}

const slotTypes = new Set(["reasoning", "message", "function_call", "custom_tool_call"]);

class ResponseSummaries {
  #response?: string;
  #items = new Set<string>();
  #invalid = false;
  #blocks = new Map<number, Summary>();

  observe(event: unknown) {
    if (this.#invalid || !record(event)) return;
    const { type, response, output_index: index, item } = event;
    if (type === "response.created") {
      if (this.#response || !record(response) || typeof response.id !== "string" || !response.id)
        this.#invalid = true;
      else this.#response = response.id;
      return;
    }
    if (type === "response.output_item.added") {
      // Pi creates content slots in arrival order, not by output_index.
      if (
        !this.#response ||
        index !== this.#items.size ||
        !record(item) ||
        typeof item.type !== "string" ||
        !slotTypes.has(item.type) ||
        typeof item.id !== "string" ||
        !item.id ||
        this.#items.has(item.id)
      ) {
        this.#invalid = true;
        return;
      }
      this.#items.add(item.id);
      if (item.type === "reasoning" && !item.redacted && !event.redacted)
        this.#blocks.set(index, { id: item.id, text: "", part: 0, done: false });
      return;
    }
    if (typeof index !== "number") return;
    const block = this.#blocks.get(index);
    if (!block) return;
    if (block.done || event.redacted || (record(event.part) && event.part.redacted)) {
      this.#blocks.delete(index);
    } else if (type === "response.output_item.done") {
      if (!finishSummary(block, item)) this.#blocks.delete(index);
    } else if (event.item_id !== block.id || event.summary_index !== block.part) {
      this.#blocks.delete(index);
    } else if (
      type === "response.reasoning_summary_text.delta" &&
      typeof event.delta === "string"
    ) {
      block.text += event.delta;
    } else if (type === "response.reasoning_summary_part.done") {
      block.text += "\n\n";
      block.part++;
    } else if (
      type !== "response.reasoning_summary_part.added" &&
      type !== "response.reasoning_summary_text.done"
    ) {
      this.#blocks.delete(index);
    }
  }

  snapshot(message: AssistantMessage, final: boolean): AssistantMessage {
    const content = message.content.map((block, index) => {
      if (block.type !== "thinking") return block;
      const summary = this.#blocks.get(index);
      // Pi continues to mutate partial blocks after they are emitted.
      const copy = { ...block };
      if (PUBLIC_SUMMARY_MARKER in copy) delete copy[PUBLIC_SUMMARY_MARKER];
      if (
        !this.#invalid &&
        this.#response &&
        message.responseId === this.#response &&
        summary?.text &&
        (!final || summary.done) &&
        !block.redacted &&
        block.thinking === summary.text
      )
        return { ...copy, [PUBLIC_SUMMARY_MARKER]: true };
      return copy;
    });
    return { ...message, content };
  }

  async *forward(
    events: AsyncIterable<AssistantMessageEvent>,
  ): AsyncIterable<AssistantMessageEvent> {
    for await (const event of events) {
      if (event.type === "done") yield { ...event, message: this.snapshot(event.message, true) };
      else if (event.type === "error") yield event;
      else yield { ...event, partial: this.snapshot(event.partial, false) };
    }
  }
}

export function providerContext(input: Context): Context {
  const messages = input.messages.map((message) => {
    if (
      message.role !== "assistant" ||
      !message.content.some((block) => PUBLIC_SUMMARY_MARKER in block)
    )
      return message;
    const content = message.content.map((block) => {
      if (!(PUBLIC_SUMMARY_MARKER in block)) return block;
      const { [PUBLIC_SUMMARY_MARKER]: _, ...clean } = block;
      return clean;
    });
    return { ...message, content };
  });
  return { ...input, messages };
}

export function streamWithSummaries(
  models: Models,
  ...[model, input, options]: Parameters<Models["streamSimple"]>
) {
  const context = providerContext(input);
  if (
    model.api !== "openai-responses" &&
    model.api !== "azure-openai-responses" &&
    model.api !== "openai-codex-responses"
  )
    return models.streamSimple(model, context, options);
  const summaries = new ResponseSummaries();
  const events = models.streamSimple(model, context, {
    ...options,
    onProviderStreamEvent(data, source) {
      summaries.observe(data);
      return options?.onProviderStreamEvent?.(data, source);
    },
  });
  return lazyStream(model, async () => summaries.forward(events), undefined, options?.signal);
}
