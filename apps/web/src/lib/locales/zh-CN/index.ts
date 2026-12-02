import { ZH_CN_COMMON } from "./common.ts";
import { ZH_CN_SETTINGS_GENERAL } from "./settings-general.ts";
import { ZH_CN_SETTINGS_MCP } from "./settings-mcp.ts";
import { ZH_CN_SETTINGS_PROVIDERS } from "./settings-providers.ts";
import { ZH_CN_TRANSCRIPT } from "./transcript.ts";
import { ZH_CN_WORKBENCH } from "./workbench.ts";

export const ZH_CN = {
  ...ZH_CN_COMMON,
  ...ZH_CN_WORKBENCH,
  ...ZH_CN_TRANSCRIPT,
  ...ZH_CN_SETTINGS_GENERAL,
  ...ZH_CN_SETTINGS_PROVIDERS,
  ...ZH_CN_SETTINGS_MCP,
} as const;

export type LocaleKey = keyof typeof ZH_CN;
