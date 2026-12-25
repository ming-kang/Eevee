import type { Message, Usage } from "@earendil-works/pi-ai";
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

export const DEFAULT_ROUTER_CONTEXT_TOKENS = 400_000;
export const DEFAULT_WORKER_CONTEXT_TOKENS = 400_000;
const MODEL_CONTEXT_FRACTION = 0.85;

export const ENV_VAR_NAME_PATTERN = "^[A-Za-z_][A-Za-z0-9_]*$";
const ENV_VAR_NAME_RE = new RegExp(ENV_VAR_NAME_PATTERN);

export function isValidEnvVarName(name: string): boolean {
  return ENV_VAR_NAME_RE.test(name);
}

export function effectiveContextTokens(
  contextWindow: number | undefined,
  targetTokens: number,
): number {
  if (contextWindow === undefined || contextWindow <= 0) {
    return targetTokens;
  }
  const modelLimit = Math.min(
    contextWindow - 1,
    Math.round(contextWindow * MODEL_CONTEXT_FRACTION),
  );
  return Math.max(1, Math.min(targetTokens, modelLimit));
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
