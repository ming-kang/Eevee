import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { posix, win32 } from "node:path";

const WINDOWS_ROOT = /^[a-z]:[\\/]/i;
const LEGACY_WSL_BASH = /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/i;
const GIT_NESTED_DIRS = new Set(["usr", "mingw64", "mingw32", "ucrt64", "clang64", "clangarm64"]);

export type ResolveWindowsBashOptions = {
  readonly shellPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly pathExists?: (path: string) => Promise<boolean>;
  readonly findOnPath?: () => Promise<string | undefined>;
};

type PowerShellKind = "pwsh" | "windows-powershell";

export type ResolvedPowerShell = {
  readonly executable: string;
  readonly kind: PowerShellKind;
  buildArgs(command: string): string[];
};

async function defaultPathExists(path: string): Promise<boolean> {
  try {
    // Windows Store execution aliases fail stat() and existsSync() but pass access().
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function readPathEnv(env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (env.PATH !== undefined) return env.PATH;
  if (env.Path !== undefined) return env.Path;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && value !== undefined) return value;
  }
  return undefined;
}

function splitWindowsPath(env: Readonly<Record<string, string | undefined>>): string[] {
  const raw = readPathEnv(env);
  if (raw === undefined || raw === "") return [];
  const separator =
    raw.includes(";") ||
    process.platform === "win32" ||
    /^[a-zA-Z]:[\\/]/.test(raw) ||
    raw.includes("\\")
      ? ";"
      : ":";
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const part of raw.split(separator)) {
    const cleaned = part.trim().replace(/^"+|"+$/g, "");
    if (cleaned === "") continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(cleaned);
  }
  return dirs;
}

function shouldUsePosixPath(base: string, platform: NodeJS.Platform): boolean {
  return platform !== "win32" || (base.startsWith("/") && !base.startsWith("//"));
}

function joinDir(base: string, platform: NodeJS.Platform, ...parts: string[]): string {
  return shouldUsePosixPath(base, platform)
    ? posix.join(base, ...parts)
    : win32.join(base, ...parts);
}

function baseName(filePath: string, platform: NodeJS.Platform): string {
  return shouldUsePosixPath(filePath, platform)
    ? posix.basename(filePath)
    : win32.basename(filePath);
}

function dirName(filePath: string, platform: NodeJS.Platform): string {
  return shouldUsePosixPath(filePath, platform) ? posix.dirname(filePath) : win32.dirname(filePath);
}

function gitBashCandidates(gitDir: string): string[] {
  const parentName = baseName(dirName(gitDir, "win32"), "win32").toLowerCase();
  const list = GIT_NESTED_DIRS.has(parentName)
    ? [
        joinDir(gitDir, "win32", "..", "..", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "..", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "..", "usr", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "usr", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "..", "..", "usr", "bin", "bash.exe"),
      ]
    : [
        joinDir(gitDir, "win32", "..", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "..", "usr", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "usr", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "..", "..", "bin", "bash.exe"),
        joinDir(gitDir, "win32", "..", "..", "usr", "bin", "bash.exe"),
      ];
  return [...new Set(list)];
}

export function isLegacyWslBashPath(shellPath: string, systemRoot?: string): boolean {
  const normalized = win32.normalize(shellPath).toLowerCase();
  if (win32.basename(normalized) === "wsl.exe") return true;
  if (systemRoot !== undefined && systemRoot !== "" && WINDOWS_ROOT.test(systemRoot)) {
    return ["System32", "Sysnative"].some(
      (directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase(),
    );
  }
  return LEGACY_WSL_BASH.test(normalized);
}

export async function resolveWindowsBash(
  options: ResolveWindowsBashOptions = {},
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const pathExists = options.pathExists ?? defaultPathExists;

  if (options.shellPath !== undefined) {
    return (await pathExists(options.shellPath)) ? options.shellPath : undefined;
  }

  const pathDirs = splitWindowsPath(env);
  for (const dir of pathDirs) {
    if (!(await pathExists(joinDir(dir, "win32", "git.exe")))) continue;
    for (const candidate of gitBashCandidates(dir)) {
      if (await pathExists(candidate)) return candidate;
    }
  }

  const programFiles = env.ProgramFiles;
  if (programFiles) {
    const candidate = joinDir(programFiles, "win32", "Git", "bin", "bash.exe");
    if (await pathExists(candidate)) return candidate;
  }
  const programFilesX86 = env["ProgramFiles(x86)"];
  if (programFilesX86) {
    const candidate = joinDir(programFilesX86, "win32", "Git", "bin", "bash.exe");
    if (await pathExists(candidate)) return candidate;
  }

  if (options.findOnPath !== undefined) {
    return options.findOnPath();
  }

  let legacyWslFallback: string | undefined;
  for (const dir of pathDirs) {
    const candidate = joinDir(dir, "win32", "bash.exe");
    if (!(await pathExists(candidate))) continue;
    if (!isLegacyWslBashPath(candidate, env.SystemRoot)) return candidate;
    legacyWslFallback ??= candidate;
  }
  return legacyWslFallback;
}
