import { isValidEnvVarName } from "@eevee/protocol";

function needsQuoting(value: string): boolean {
  if (value.length === 0) return false;
  if (value.trim() !== value) return true;
  if (value.startsWith('"') || value.startsWith("'") || value.startsWith("#")) return true;
  return /[\r\n\0]/.test(value);
}

export function formatEnvText(env: Readonly<Record<string, string>> | undefined): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([key, value]) => `${key}=${needsQuoting(value) ? JSON.stringify(value) : value}`)
    .join("\n");
}

export function parseEnvText(text: string): {
  readonly env: Record<string, string>;
  readonly error?: string;
} {
  const env: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = rawLine.indexOf("=");
    if (eq <= 0) {
      return { env, error: `Line ${i + 1}: expected KEY=VALUE` };
    }
    const key = rawLine.slice(0, eq).trim();
    if (!isValidEnvVarName(key)) {
      return { env, error: `Line ${i + 1}: invalid variable name "${key}"` };
    }
    const rawValue = rawLine.slice(eq + 1);
    const trimmedValue = rawValue.trim();
    let value: string;
    if (trimmedValue.startsWith('"') && trimmedValue.endsWith('"') && trimmedValue.length >= 2) {
      try {
        const parsed: unknown = JSON.parse(trimmedValue);
        value = typeof parsed === "string" ? parsed : trimmedValue.slice(1, -1);
      } catch {
        value = trimmedValue.slice(1, -1);
      }
    } else if (
      trimmedValue.startsWith("'") &&
      trimmedValue.endsWith("'") &&
      trimmedValue.length >= 2
    ) {
      value = trimmedValue.slice(1, -1);
    } else {
      value = trimmedValue;
    }
    env[key] = value;
  }
  return { env };
}
