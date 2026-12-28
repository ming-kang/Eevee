import { execFile } from "node:child_process";
import { opendir, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, posix, win32 } from "node:path";
import { promisify } from "node:util";
import type { DirectoryEntry } from "@eevee/protocol";

type Folders = { downloads?: string; documents?: string; desktop?: string };

export function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export async function browsable(path: string): Promise<boolean> {
  try {
    await (await opendir(path)).close();
    return true;
  } catch {
    return false;
  }
}

export function xdgFolders(home: string, config: string): Folders {
  const folders: Folders = {};
  for (const line of config.split(/\r?\n/)) {
    const match = /^\s*XDG_(DOWNLOAD|DOCUMENTS|DESKTOP)_DIR="((?:[^"\\]|\\.)*)"/.exec(line);
    if (!match) continue;
    const [, key, value = ""] = match;
    const path = value.replace(
      /^\$HOME(?=\/|$)|\\(["\\$`])/g,
      (_, escaped: string | undefined) => escaped ?? home,
    );
    if (!posix.isAbsolute(path)) continue;
    if (key === "DOWNLOAD") folders.downloads = path;
    if (key === "DOCUMENTS") folders.documents = path;
    if (key === "DESKTOP") folders.desktop = path;
  }
  return folders;
}

const shellFoldersScript = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$key = Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders'
foreach ($name in '{374DE290-123F-4565-9164-39C4925E467B}', 'Personal', 'Desktop') {
  [Console]::WriteLine([string]$key.GetValue($name))
}`;

let shellFolders: Promise<Folders> | undefined;
async function windowsFolders(): Promise<Folders> {
  const exe = join(
    process.env.SystemRoot ?? "",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  if (!win32.isAbsolute(exe)) return {};
  const { stdout } = await promisify(execFile)(
    exe,
    ["-NoProfile", "-NonInteractive", "-Command", shellFoldersScript],
    { windowsHide: true, timeout: 3000 },
  );
  const [downloads, documents, desktop] = stdout.split(/\r?\n/);
  return { downloads, documents, desktop };
}

async function redirectedFolders(home: string): Promise<Folders> {
  if (process.platform === "win32") {
    if (pathKey(home) !== pathKey(userInfo().homedir)) return {};
    shellFolders ??= windowsFolders().catch(() => ({}));
    return shellFolders;
  }
  if (process.platform === "darwin") return {};
  const config = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return xdgFolders(home, await readFile(join(config, "user-dirs.dirs"), "utf8"));
}

export async function resolvePlaces(
  home: string,
  folders: Folders,
  systemDrive: string | undefined,
  readable: (path: string) => Promise<boolean>,
): Promise<DirectoryEntry[]> {
  const paths = systemDrive ? win32 : posix;
  const system = systemDrive ? win32.parse(`${systemDrive}\\`).root : "/";
  const folder = (path: string | undefined, name: string) =>
    path && paths.isAbsolute(path) ? paths.resolve(path) : paths.join(home, name);
  const candidates: DirectoryEntry[] = [
    { name: system, path: system, place: "system" },
    { name: "~", path: home, place: "home" },
    { name: "Downloads", path: folder(folders.downloads, "Downloads"), place: "downloads" },
    { name: "Documents", path: folder(folders.documents, "Documents"), place: "documents" },
    { name: "Desktop", path: folder(folders.desktop, "Desktop"), place: "desktop" },
  ];
  const accessible = await Promise.all(candidates.map(({ path }) => readable(path)));
  const seen = new Set<string>();
  return candidates.filter(({ path }, index) => {
    const key = systemDrive ? path.toLowerCase() : path;
    if (!accessible[index] || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function directoryPlaces(home: string): Promise<DirectoryEntry[]> {
  const folders = await redirectedFolders(home).catch(() => ({}));
  const drive =
    process.platform === "win32"
      ? process.env.SystemDrive || win32.parse(process.env.SystemRoot || home).root
      : undefined;
  return resolvePlaces(home, folders, drive, browsable);
}
