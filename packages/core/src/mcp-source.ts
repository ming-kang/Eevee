import type { Registry } from "@earendil-works/pi-durable";
import type { WorkerRole } from "./roles.ts";

export type McpToolSource = {
  bindRegistry(registry: Registry): () => void;
  extensionNamesFor(role: WorkerRole): readonly string[];
  subscribe(listener: () => void): () => void;
};
