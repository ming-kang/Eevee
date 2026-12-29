import type { EeveeClient } from "@eevee/protocol/client";
import { client } from "../../lib/client.ts";
import { SharedStore } from "../../store/shared.ts";

export class GenuiPreference extends SharedStore<{ enabled: boolean }> {
  #loaded = false;
  #version = 0;
  #client: Pick<EeveeClient, "getSettings">;

  constructor(api: Pick<EeveeClient, "getSettings">) {
    super({ enabled: true });
    this.#client = api;
  }

  update(enabled: boolean) {
    this.#version++;
    this.#loaded = true;
    if (this.getSnapshot().enabled !== enabled) this.patch({ enabled });
  }

  async refresh(signal?: AbortSignal) {
    const version = ++this.#version;
    try {
      const settings = await this.#client.getSettings(signal);
      if (!signal?.aborted && this.#version === version) this.update(settings.genui !== false);
    } catch {
      if (this.#version === version) this.#loaded = false;
    }
  }

  protected start(signal: AbortSignal) {
    if (!this.#loaded) void this.refresh(signal);
  }
}

export const preference = new GenuiPreference(client);
