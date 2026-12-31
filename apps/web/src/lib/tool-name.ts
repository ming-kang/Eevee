import type { Locale } from "../i18n.ts";

const TOOL_NAMES = new Map<string, string | Record<Locale, string>>([
  ["bash", "Bash"],
  ["read", "Read"],
  ["local_path", { "zh-CN": "本地路径", en: "Local Path" }],
  ["write", "Write"],
  ["edit", "Edit"],
  ["powershell", "PowerShell"],
  ["codemode", "CodeMode"],
  ["worker", "Worker"],
  ["ask_user", "Ask User"],
  ["ticket", "Ticket"],
  ["history", "History"],
  ["thinking", "Thinking"],
  ["tasks", "Tasks"],
  ["ls", "LS"],
  ["find", "Find"],
  ["grep", "Grep"],
  ["withdraw_question", "Withdraw Question"],
  ["message_router", "Message Router"],
  ["end_turn", "End Turn"],
  ["tool_search", "Tool Search"],
  ["list_mcp_resources", "List MCP Resources"],
  ["list_mcp_resource_templates", "List MCP Resource Templates"],
  ["read_mcp_resource", "Read MCP Resource"],
]);

export function toolName(name: string, locale: Locale = "en"): string {
  const label = TOOL_NAMES.get(name) ?? name;
  return typeof label === "string" ? label : label[locale];
}
