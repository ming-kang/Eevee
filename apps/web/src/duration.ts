export function duration(ms: number): string {
  if (ms > 0 && ms < 100) return "<0.1s";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  return clock(Math.round(ms / 1000));
}

export function clock(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const [whole, unit, rest, small] =
    minutes < 60
      ? [minutes, "m", seconds % 60, "s"]
      : [Math.floor(minutes / 60), "h", minutes % 60, "m"];
  return rest ? `${whole}${unit} ${rest}${small}` : `${whole}${unit}`;
}
