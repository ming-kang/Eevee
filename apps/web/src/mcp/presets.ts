import type { LocaleKey } from "../i18n-core.ts";
import type { McpFormState } from "./form.ts";

type McpPreset = {
  readonly name: string;
  readonly label: string;
  readonly hint: LocaleKey;
  readonly form: Pick<McpFormState, "transport" | "commandLine" | "url">;
};

const local = (commandLine: string) => ({ transport: "stdio", commandLine, url: "" }) as const;
const remote = (url: string) => ({ transport: "http", commandLine: "", url }) as const;

export const MCP_PRESETS: readonly McpPreset[] = [
  {
    name: "playwright",
    label: "Playwright",
    hint: "Use a browser",
    form: local("npx -y @playwright/mcp@latest"),
  },
  {
    name: "chrome-devtools",
    label: "Chrome DevTools",
    hint: "Debug web pages",
    form: local("npx -y chrome-devtools-mcp@latest"),
  },
  {
    name: "context7",
    label: "Context7",
    hint: "Look up library docs",
    form: remote("https://mcp.context7.com/mcp"),
  },
  {
    name: "deepwiki",
    label: "DeepWiki",
    hint: "Ask about GitHub repos",
    form: remote("https://mcp.deepwiki.com/mcp"),
  },
  {
    name: "notion",
    label: "Notion",
    hint: "Pages and databases",
    form: remote("https://mcp.notion.com/mcp"),
  },
  {
    name: "linear",
    label: "Linear",
    hint: "Issues and projects",
    form: remote("https://mcp.linear.app/mcp"),
  },
];

export const availableMcpPresets = (taken: readonly string[]) =>
  MCP_PRESETS.filter(({ name }) => !taken.includes(name));

export const isMcpPresetChosen = (preset: McpPreset, name: string, form: McpFormState) =>
  name.trim() === preset.name &&
  form.transport === preset.form.transport &&
  form.commandLine === preset.form.commandLine &&
  form.url === preset.form.url;
