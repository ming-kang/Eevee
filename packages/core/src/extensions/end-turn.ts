import { defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";

export const endTurnTool = defineTool({
  name: "end_turn",
  replay: "safe",
  callers: ["model"],
  description: "End quietly. Pending work continues. Call alone.",
  parameters: obj({}),
  execute: async () => ({
    output: [{ type: "text", text: "Turn ended silently." }],
    control: { terminate: true },
  }),
});
