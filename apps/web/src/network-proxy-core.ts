import type { NetworkProxy } from "@eevee/protocol";

export function normalizeProxyInput(value: string): string {
  const trimmed = value.trim();
  return trimmed === "" || trimmed.includes("://") ? trimmed : `http://${trimmed}`;
}

export function proxySetting(input: { url: string; noProxy: string }): NetworkProxy | null {
  const url = normalizeProxyInput(input.url);
  if (!url) return null;
  const noProxy = input.noProxy
    .split(/[\s,]+/)
    .filter(Boolean)
    .join(",");
  return { url, ...(noProxy && { noProxy }) };
}
