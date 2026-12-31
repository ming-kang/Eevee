import assert from "node:assert/strict";
import test from "node:test";
import { toolName } from "./tool-name.ts";

test("toolName maps known platform tools and thinking to agreed display names", () => {
  const expected: Record<string, string> = {
    bash: "Bash",
    read: "Read",
    open: "Open",
    write: "Write",
    edit: "Edit",
    powershell: "PowerShell",
    codemode: "CodeMode",
    worker: "Worker",
    ask_user: "Ask User",
    ticket: "Ticket",
    history: "History",
    thinking: "Thinking",
    tasks: "Tasks",
    ls: "LS",
    find: "Find",
    grep: "Grep",
    withdraw_question: "Withdraw Question",
    message_router: "Message Router",
    end_turn: "End Turn",
    tool_search: "Tool Search",
    list_mcp_resources: "List MCP Resources",
    list_mcp_resource_templates: "List MCP Resource Templates",
    read_mcp_resource: "Read MCP Resource",
  };
  assert.equal(toolName("open", "zh-CN"), "打开");
  assert.equal(toolName("local_path", "zh-CN"), "local_path");
  for (const [raw, display] of Object.entries(expected)) {
    assert.equal(toolName(raw), display, raw);
  }
});

test("toolName keeps unknown, custom, MCP and prototype-like names unchanged", () => {
  for (const name of [
    "mcp__github__search_issues",
    "mcp__my_server__customTool",
    "my_custom_tool",
    "customTool",
    "constructor",
    "__proto__",
    "toString",
    "Bash",
    "Read",
    "",
  ]) {
    assert.equal(toolName(name), name);
  }
});

test("toolName returns a display string without mutating caller values", () => {
  const args = { name: "bash", label: "bash" };
  assert.equal(toolName(args.name), "Bash");
  assert.deepEqual(args, { name: "bash", label: "bash" });
});
