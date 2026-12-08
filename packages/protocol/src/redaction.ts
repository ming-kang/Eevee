export const REDACTED_SECRET = "[REDACTED]" as const;

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cf-aig-authorization",
  "x-auth-token",
]);

const SENSITIVE_HEADER_RE =
  /(?:^|[-_])(auth|authorization|token|secret|key|password|passwd|credential|cookie)(?:$|[-_])/i;

export function isSecretReference(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length === 0 ||
    trimmed === REDACTED_SECRET ||
    trimmed.startsWith("$") ||
    trimmed.startsWith("!")
  );
}

export function isSensitiveHeaderName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return SENSITIVE_HEADER_NAMES.has(normalized) || SENSITIVE_HEADER_RE.test(normalized);
}

export function redactSecretValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return isSecretReference(value) ? value : REDACTED_SECRET;
}

export function redactHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const key in headers) {
    if (!Object.hasOwn(headers, key)) continue;
    const value = headers[key] as string;
    out[key] = isSensitiveHeaderName(key) && !isSecretReference(value) ? REDACTED_SECRET : value;
  }
  return out;
}

export function redactEnvMap(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const key in env) {
    if (!Object.hasOwn(env, key)) continue;
    const value = env[key] as string;
    out[key] = isSecretReference(value) ? value : REDACTED_SECRET;
  }
  return out;
}

export function resolveRedactedSecret(
  incoming: string | undefined,
  existing: string | undefined,
): string | undefined {
  if (incoming === REDACTED_SECRET) {
    return existing === REDACTED_SECRET ? undefined : existing;
  }
  return incoming;
}

export function mergeRedactedRecord(
  incoming: Readonly<Record<string, string>> | undefined,
  existing: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (incoming === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === REDACTED_SECRET) {
      if (existing !== undefined && Object.hasOwn(existing, key)) {
        const existingValue = existing[key];
        if (existingValue !== undefined && existingValue !== REDACTED_SECRET) {
          out[key] = existingValue;
        }
      }
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function mergeRedactedHeaders(
  incoming: Readonly<Record<string, string>> | undefined,
  existing: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (incoming === undefined) return undefined;
  let existingLower: Map<string, string> | undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === REDACTED_SECRET) {
      if (existing !== undefined) {
        if (Object.hasOwn(existing, key)) {
          const exact = existing[key];
          if (exact !== undefined && exact !== REDACTED_SECRET) {
            out[key] = exact;
            continue;
          }
        }
        if (existingLower === undefined) {
          existingLower = new Map();
          for (const [existingKey, existingValue] of Object.entries(existing)) {
            const lowerKey = existingKey.toLowerCase();
            if (!existingLower.has(lowerKey)) {
              existingLower.set(lowerKey, existingValue);
            }
          }
        }
        const matched = existingLower.get(key.toLowerCase());
        if (matched !== undefined && matched !== REDACTED_SECRET) {
          out[key] = matched;
        }
      }
      continue;
    }
    out[key] = value;
  }
  return out;
}
