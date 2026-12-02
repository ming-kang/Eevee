import { isValidEnvVarName } from "@eevee/protocol";
import { type TranslateFn, t } from "./i18n.ts";
import { formatKeyValueText, type KeyValueTextError, parseKeyValueText } from "./key-value.ts";

export type EnvTextError = KeyValueTextError;

export function formatEnvText(env: Readonly<Record<string, string>> | undefined): string {
  return formatKeyValueText(env, { quoteValues: true });
}

export function parseEnvText(text: string): {
  readonly env: Record<string, string>;
  readonly error?: EnvTextError;
} {
  const result = parseKeyValueText(text, {
    allowComments: true,
    unquoteValues: true,
    validateKey: isValidEnvVarName,
  });
  return result.ok ? { env: result.value } : { env: result.value, error: result.error };
}

export function formatEnvTextError(error: EnvTextError, translate: TranslateFn = t): string {
  switch (error.code) {
    case "expected_pair":
      return translate("env.error.expectedPair", { line: error.line });
    case "missing_key":
      return translate("env.error.missingKey", { line: error.line });
    case "invalid_key":
      return translate("env.error.invalidName", { line: error.line, key: error.key });
  }
}
