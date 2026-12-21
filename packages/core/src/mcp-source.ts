import type { Registry } from "@earendil-works/pi-durable";
import type { AgentRole } from "@eevee/protocol";

export type McpToolSource = {
  bindRegistry(registry: Registry): () => void;
  extensionNamesFor(role: AgentRole): readonly string[];
  subscribe(listener: () => void): () => void;
};
