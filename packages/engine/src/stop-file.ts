import { type FSWatcher, watch } from "node:fs";
import { basename, dirname } from "node:path";

export function watchStopFile(
  filePath: string,
  checkMatch: () => Promise<boolean>,
  onTriggered: () => void,
  pollIntervalMs = 500,
): () => void {
  let stopped = false;
  let checking = false;
  let recheck = false;
  let watcher: FSWatcher | undefined;
  let fallbackTimer: ReturnType<typeof setInterval> | undefined;

  const stop = () => {
    stopped = true;
    if (fallbackTimer !== undefined) {
      clearInterval(fallbackTimer);
      fallbackTimer = undefined;
    }
    if (watcher !== undefined) {
      watcher.close();
      watcher = undefined;
    }
  };

  const check = () => {
    if (stopped) return;
    if (checking) {
      recheck = true;
      return;
    }
    checking = true;
    void checkMatch()
      .then((matched) => {
        if (matched && !stopped) {
          stop();
          onTriggered();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        checking = false;
        if (recheck && !stopped) {
          recheck = false;
          check();
        }
      });
  };

  const stopFileName = basename(filePath);
  try {
    watcher = watch(dirname(filePath), (_eventType, filename) => {
      if (filename === null || filename === undefined || String(filename) === stopFileName) {
        check();
      }
    });
    watcher.on("error", () => {
      watcher?.close();
      watcher = undefined;
    });
  } catch {
    watcher = undefined;
  }
  fallbackTimer = setInterval(check, pollIntervalMs);
  fallbackTimer.unref?.();
  check();
  return stop;
}
