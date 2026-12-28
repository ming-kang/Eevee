import type { Workspace } from "@eevee/protocol";

export function roots(...paths: string[]): Workspace[] {
  return paths.map((path, i) => ({ key: `ws-${i + 1}`, path, binding: 1 }));
}
