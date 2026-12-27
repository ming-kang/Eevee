import { execFileSync } from "node:child_process";
import { assertVersion } from "../packages/engine/src/release.ts";

export function nextVersion(now: Date, tags: string[]): string {
  const date = now.toISOString().slice(2, 10).replace("-", ".").replace("-", "");
  const prefix = `v${date}.`;
  let sequence = 1;
  for (const tag of tags) {
    if (!tag.startsWith(prefix)) continue;
    assertVersion(tag.slice(1));
    sequence = Math.max(sequence, Number(tag.slice(prefix.length)) + 1);
  }
  const result = `${date}.${sequence}`;
  assertVersion(result);
  return result;
}

if (import.meta.main) {
  const tags = execFileSync("git", ["tag", "--list", "v*"], { encoding: "utf8" });
  console.log(nextVersion(new Date(), tags.split(/\r?\n/)));
}
