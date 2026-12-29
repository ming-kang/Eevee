export const LIMITS = {
  sourceChars: 32_768,
  revisionChars: 4_096,
  syntaxDepth: 128,
  renderSteps: 100_000,
  eventSteps: 50_000,
  evalDepth: 600,
  callDepth: 64,
  arrayLength: 10_000,
  stringLength: 100_000,
  elements: 3_000,
  outputCells: 50_000,
  outputChars: 300_000,
  outputDepth: 64,
  keyChars: 100,
  stateCells: 10_000,
  stateChars: 100_000,
  messageChars: 400,
  hostText: 20_000,
  actionsPerClick: 1,
  tickets: 20,
  images: 24,
  linkChars: 2_048,
  diagnostics: 20,
} as const;

export const CHARS_PER_STEP = 32;
export const SEARCH_CHARS_PER_STEP = 64;
export const ERROR_STEPS = 50;
