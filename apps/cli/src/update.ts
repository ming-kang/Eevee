import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function update(): void {
  const cwd = fileURLToPath(new URL("../../../", import.meta.url));
  if (!existsSync(join(cwd, ".git"))) {
    throw new Error("ev update requires a Git checkout. Update using your installation method.");
  }
  console.log("Rebuilding the current checkout. Pull newer source first if needed.");
  const commands = ["npm ci", "npm run build"];
  for (const command of commands) {
    const result = spawnSync(command, { cwd, stdio: "inherit", shell: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Update failed: ${command}`);
  }
}
