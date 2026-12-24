import { LIMITS } from "./limits.ts";

// "style" is an optional choice that fell back to its default: nothing the user should see is missing.
export type Phase = "syntax" | "unsupported" | "state" | "eval" | "catalog" | "style" | "budget";

export interface Diagnostic {
  phase: Phase;
  message: string;
  offset?: number;
  line?: number;
  column?: number;
}

export const losesContent = ({ phase }: Pick<Diagnostic, "phase">) => phase !== "style";

export class GenuiError extends Error {
  readonly phase: Phase;
  readonly offset: number | undefined;
  readonly silent: boolean;

  constructor(phase: Phase, message: string, offset?: number, silent = false) {
    super(
      message.length > LIMITS.messageChars
        ? `${message.slice(0, LIMITS.messageChars)}...`
        : message,
    );
    this.phase = phase;
    this.offset = offset;
    this.silent = silent;
  }
}

export function locate(source: string, diagnostic: Diagnostic): Diagnostic {
  if (diagnostic.offset === undefined) return diagnostic;
  const before = source.slice(0, diagnostic.offset).split(/\r\n|\r|\n/);
  return {
    ...diagnostic,
    line: before.length,
    column: (before.at(-1)?.length ?? 0) + 1,
  };
}

export function toGenuiError(error: unknown): GenuiError {
  if (error instanceof GenuiError) return error;
  if (error instanceof RangeError) {
    return new GenuiError("budget", "The program is nested too deeply. Flatten it.");
  }
  return new GenuiError(
    "eval",
    `Internal error: ${error instanceof Error ? error.message : "unknown"}`,
  );
}
