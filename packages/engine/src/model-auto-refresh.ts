import { setTimeout as delay } from "node:timers/promises";
import { logOperation } from "@eevee/core";
import type { RefreshModelsRequest } from "@eevee/protocol";
import { type ProviderDeps, refreshModels } from "./engine-providers.ts";

const CHECK_INTERVAL_MS = 60 * 60_000;
const SIGN_IN_WAIT_MS = 3_000;

export type ModelAutoRefresh = {
  signedIn(providerId: string): Promise<void>;
  stop(): void;
};

export function startModelAutoRefresh(deps: ProviderDeps): ModelAutoRefresh {
  const stopped = new AbortController();

  const refresh = async (input?: RefreshModelsRequest): Promise<void> => {
    try {
      const { errors } = await refreshModels(deps, input, stopped.signal);
      const failed = Object.keys(errors);
      if (failed.length > 0) logOperation("models.refresh_failed", { reason: failed.join(",") });
    } catch {
      logOperation("models.refresh_failed");
    }
  };

  const timer = setInterval(() => void refresh(), CHECK_INTERVAL_MS);
  timer.unref();
  void refresh();

  return {
    signedIn: (providerId) =>
      Promise.race([
        refresh({ providers: [providerId], force: true }),
        delay(SIGN_IN_WAIT_MS, undefined, { ref: false }),
      ]),
    stop: () => {
      clearInterval(timer);
      stopped.abort();
    },
  };
}
