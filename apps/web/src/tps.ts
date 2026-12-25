import { estimateTokens } from "@eevee/protocol";

export { estimateTokens };

const minimumWindowMs = 250;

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
    let tokens = 0;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index] ?? "";
      const previous = this.#parts[index] ?? "";
      if (part.startsWith(previous)) {
        tokens += estimateTokens(part.slice(previous.length));
      }
    }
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
