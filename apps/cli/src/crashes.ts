import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CRASHES = 5;

export type Crash = {
  at: number;
  pid: number;
  kind: "uncaughtException" | "unhandledRejection";
  reported?: boolean;
};

function isCrash(value: unknown): value is Crash {
  return (
    typeof value === "object" &&
    value !== null &&
    "at" in value &&
    typeof value.at === "number" &&
    Number.isFinite(value.at) &&
    "pid" in value &&
    Number.isInteger(value.pid) &&
    "kind" in value &&
    (value.kind === "uncaughtException" || value.kind === "unhandledRejection")
  );
}

function readCrashes(root: string): Crash[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, "crashes.json"), "utf8"));
    return Array.isArray(parsed) ? parsed.filter(isCrash) : [];
  } catch {
    return [];
  }
}

const recentCrashes = (crashes: Crash[], now: number): Crash[] =>
  crashes.filter(({ at }) => at > now - RETENTION_MS).slice(-MAX_CRASHES);

function save(root: string, crashes: Crash[]): void {
  mkdirSync(root, { recursive: true });
  const temp = join(root, `crashes.${process.pid}.tmp`);
  writeFileSync(temp, JSON.stringify(crashes), { mode: 0o600 });
  renameSync(temp, join(root, "crashes.json"));
}

export function recordCrash(root: string, kind: Crash["kind"], now = Date.now()): void {
  save(
    root,
    [...recentCrashes(readCrashes(root), now), { kind, pid: process.pid, at: now }].slice(
      -MAX_CRASHES,
    ),
  );
}

export function listRecentCrashes(root: string, now = Date.now()): Crash[] {
  return recentCrashes(readCrashes(root), now);
}

export function takeCrashNotices(root: string, now = Date.now()): Crash[] {
  const crashes = readCrashes(root);
  const recent = recentCrashes(crashes, now);
  const unread = recent.filter((crash) => !crash.reported);
  if (unread.length > 0 || recent.length !== crashes.length)
    save(
      root,
      recent.map((crash) => ({ ...crash, reported: true })),
    );
  return unread;
}
