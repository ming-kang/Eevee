import { defineExtension } from "@earendil-works/pi-durable";

const SHELL_PATHS_EXTENSION = "eevee.shell-paths";

// Older conversations reference this extension until role reconfiguration.
export function createShellPathsExtension() {
  return defineExtension({ name: SHELL_PATHS_EXTENSION });
}
