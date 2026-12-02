import type { ToolExecutionResult } from "@earendil-works/pi-durable";

export function toolErrorResult(message: string): ToolExecutionResult<never> {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
  };
}
