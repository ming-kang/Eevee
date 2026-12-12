import { InvalidArgumentError } from "commander";

export const DEFAULT_PORT = 13300;
const PORT_RANGE = "an integer between 0 and 65535";
const ROOT_FLAGS = new Set(["-h", "--help", "-v", "--version"]);

function toPort(value: string): number | undefined {
  return /^\d+$/.test(value) && Number(value) <= 65535 ? Number(value) : undefined;
}

export function parsePort(value: string): number {
  const port = toPort(value);
  if (port === undefined) throw new InvalidArgumentError(`Port must be ${PORT_RANGE}.`);
  return port;
}

export function resolveDefaultPort(env: NodeJS.ProcessEnv): number {
  const value = env.EEVEE_PORT?.trim();
  if (!value) return DEFAULT_PORT;
  const port = toPort(value);
  if (port === undefined) throw new Error(`EEVEE_PORT must be ${PORT_RANGE}, got "${value}".`);
  return port;
}

export function parseLineCount(value: string): number {
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count)) {
    throw new InvalidArgumentError("Lines must be a non-negative integer.");
  }
  return count;
}

export function withDefaultCommand(args: readonly string[]): string[] {
  const [first] = args;
  const startsWithStartOption = first?.startsWith("-") === true && !ROOT_FLAGS.has(first);
  return first === undefined || startsWithStartOption ? ["start", ...args] : [...args];
}
