export function inputNumber(draft: string | undefined) {
  if (!draft?.trim()) return;
  const value = Number(draft);
  if (Number.isFinite(value)) return value;
}

function decimals(value: number) {
  const [digits, exponent] = String(value).split("e");
  return (digits?.split(".")[1]?.length ?? 0) - Number(exponent ?? 0);
}

export function moveNumber(value: number, by: number) {
  const places = Math.max(0, decimals(value), decimals(by));
  const next = value + by;
  return places <= 100 ? Number(next.toFixed(places)) : next;
}
