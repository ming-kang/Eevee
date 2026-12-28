import type { Message, Model, Usage } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateContextTokens,
} from "@earendil-works/pi-ai/utils/estimate";

export type { Message, Usage } from "@earendil-works/pi-ai";
export {
  calculateContextTokens,
  estimateContextTokens,
  estimateMessageTokens,
  estimateTextTokens,
} from "@earendil-works/pi-ai/utils/estimate";

export function contextTokensOfMessages(messages: readonly Message[]): number {
  return estimateContextTokens(messages).tokens;
}

export function messageTotalTokens(
  usage:
    | {
        readonly totalTokens?: number;
        readonly input?: number;
        readonly output?: number;
        readonly cacheRead?: number;
        readonly cacheWrite?: number;
      }
    | undefined,
): number | undefined {
  if (!usage) return undefined;
  const total = calculateContextTokens({
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ...usage,
  } as Usage);
  return total > 0 ? total : undefined;
}

export const ENV_VAR_NAME_PATTERN = "^[A-Za-z_][A-Za-z0-9_]*$";
const ENV_VAR_NAME_RE = new RegExp(ENV_VAR_NAME_PATTERN);

export function isValidEnvVarName(name: string): boolean {
  return ENV_VAR_NAME_RE.test(name);
}

const PI_CONTEXT_MARGIN = 4_096;

export function contextBudget(
  model: Pick<Model<string>, "contextWindow" | "maxTokens"> | undefined,
): { start: number; wait: number } | undefined {
  if (!model || !Number.isSafeInteger(model.contextWindow)) return undefined;
  const { contextWindow, maxTokens } = model;
  const start = Math.min(Math.floor(contextWindow * 0.8), 350_000);
  const wait = Math.min(Math.floor(contextWindow * 0.85), 400_000);
  const responseLimit = Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : Infinity;
  const responseReserve = Math.min(Math.floor(contextWindow / 8), 8_192, responseLimit);
  const safeInput = contextWindow - PI_CONTEXT_MARGIN - responseReserve;
  const shift = Math.max(0, wait - safeInput);
  if (start <= shift) return undefined;
  return { start: start - shift, wait: wait - shift };
}

function isWideCode(code: number): boolean {
  return (
    code <= 0x11ff ||
    (code >= 0x2e80 &&
      (code <= 0x9fff ||
        (code >= 0xa960 && code <= 0xa97f) ||
        (code >= 0xac00 && code <= 0xd7ff) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe4f) ||
        (code >= 0xff00 && code <= 0xffef)))
  );
}

export function estimateTokens(text: string): number {
  let wide = 0;
  let narrow = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x1100) {
      narrow++;
    } else if (isWideCode(code)) {
      wide++;
    } else {
      narrow++;
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
    }
  }
  return wide + Math.ceil(narrow / 4);
}
