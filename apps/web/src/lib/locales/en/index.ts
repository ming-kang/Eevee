import type { LocaleKey } from "../zh-CN/index.ts";
import { EN_COMMON } from "./common.ts";
import { EN_SETTINGS_GENERAL } from "./settings-general.ts";
import { EN_SETTINGS_MCP } from "./settings-mcp.ts";
import { EN_SETTINGS_PROVIDERS } from "./settings-providers.ts";
import { EN_TRANSCRIPT } from "./transcript.ts";
import { EN_WORKBENCH } from "./workbench.ts";

export const EN: Readonly<Record<LocaleKey, string>> = {
  ...EN_COMMON,
  ...EN_WORKBENCH,
  ...EN_TRANSCRIPT,
  ...EN_SETTINGS_GENERAL,
  ...EN_SETTINGS_PROVIDERS,
  ...EN_SETTINGS_MCP,
};
