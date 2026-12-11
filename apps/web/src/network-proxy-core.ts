export function normalizeProxyInput(value: string): string {
  const trimmed = value.trim();
  return trimmed === "" || trimmed.includes("://") ? trimmed : `http://${trimmed}`;
}
