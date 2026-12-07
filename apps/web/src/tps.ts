const minimumWindowMs = 250;
const cjk = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\p{Script=Han}]/u;

export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const char of text) tokens += cjk.test(char) ? 1 : 0.25;
  return tokens;
}

function rate(tokens: number, ms: number) {
  return ms >= minimumWindowMs && tokens >= 2 ? Math.round((tokens * 1000) / ms) : undefined;
}

type Observation = { tokens: number; opening: number; windowMs: number };

export function settledTps(output?: number, durationMs?: number, stream?: Observation) {
  if (output !== undefined && output > 0 && durationMs !== undefined) {
    const windowMs = Math.min(stream?.windowMs ?? 0, durationMs);
    const streamedShare =
      stream && windowMs >= minimumWindowMs ? Math.min(1, stream.tokens / output) : 0;
    return rate(output, durationMs - (durationMs - windowMs) * streamedShare);
  }
  if (stream) return rate(stream.tokens - stream.opening, stream.windowMs);
}

export class TpsTracker {
  #first?: number;
  #last?: number;
  #opening = 0;
  #tokens = 0;
  #parts: readonly string[] = [];
  #display?: number;
  #lastDisplay = 0;

  observe(parts: readonly string[], now: number) {
    const tokens = parts.reduce(
      (total, part, index) =>
        total +
        (part.startsWith(this.#parts[index] ?? "")
          ? estimateTokens(part.slice(this.#parts[index]?.length ?? 0))
          : 0),
      0,
    );
    this.#parts = parts;
    if (!tokens) return this.#display;
    if (this.#first === undefined) {
      this.#first = now;
      this.#opening = tokens;
    }
    this.#last = now;
    this.#tokens += tokens;
    const speed = rate(this.#tokens - this.#opening, now - this.#first);
    if (speed !== undefined && (this.#display === undefined || now - this.#lastDisplay >= 200)) {
      this.#display = speed;
      this.#lastDisplay = now;
    }
    return this.#display;
  }

  finish(now: number): Observation | undefined {
    if (this.#first === undefined || this.#last === undefined) return;
    return {
      tokens: this.#tokens,
      opening: this.#opening,
      windowMs: Math.max(this.#last, now) - this.#first,
    };
  }
}
