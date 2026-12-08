const minimumWindowMs = 250;

export function estimateTokens(text: string): number {
  let tokens = 0;
  for (let i = 0, len = text.length; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x2e80) {
      tokens += 0.25;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        tokens += cp >= 0x20000 && cp <= 0x3ffff ? 1 : 0.25;
        i++;
        continue;
      }
    }
    tokens +=
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x2e80 && code <= 0x2fdf)
        ? 1
        : 0.25;
  }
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
