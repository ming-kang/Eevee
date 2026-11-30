export const DEFAULT_ROUTER_CONTEXT_TOKENS = 400_000;
export const DEFAULT_WORKER_CONTEXT_TOKENS = 400_000;
export const DEFAULT_ROUTER_MEMORY_VIEW_RATIO = 0.1;
export const DEFAULT_WORKER_KEEP_RECENT_RATIO = 0.1;
export const MIN_CONTEXT_RATIO = 0.01;
export const MAX_CONTEXT_RATIO = 0.85;
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;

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
  const reserve = Math.max(DEFAULT_COMPACTION_RESERVE_TOKENS, contextWindow - targetTokens);
  return contextWindow > reserve ? contextWindow - reserve : targetTokens;
}

const WIDE_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x11ff],
  [0x2e80, 0x9fff],
  [0xa960, 0xa97f],
  [0xac00, 0xd7ff],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xffef],
];

function isWideChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return WIDE_CODE_POINT_RANGES.some(([low, high]) => code >= low && code <= high);
}

export function estimateTokens(text: string): number {
  let wide = 0;
  let narrow = 0;
  for (const char of text) {
    if (isWideChar(char)) wide += 1;
    else narrow += 1;
  }
  return wide + Math.ceil(narrow / 4);
}
