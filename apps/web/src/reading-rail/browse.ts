import { clamp } from "./scale.ts";

export function previewTurns(turn: number, total: number, count: number) {
  const size = Math.min(total, count);
  const first = clamp(turn - Math.floor(size / 2), 0, total - size);
  return Array.from({ length: size }, (_, i) => first + i);
}

export function messageNeighbors(turn: number, total: number) {
  return [turn - 1, turn, turn + 1].filter((index) => index >= 0 && index < total);
}

type Region = "body" | "rail";

const notch = 100;

function wheelPixels(delta: number, mode: number) {
  if (mode === 2) return delta * 10 * notch;
  if (mode === 1) return (delta * notch) / 3;
  const amount = Math.abs(delta);
  return amount >= notch && amount <= 125 ? Math.sign(delta) * notch : delta;
}

export class WheelSequence {
  #region?: Region;
  #last = 0;
  #fraction = 0;

  reset() {
    this.#region = undefined;
    this.#fraction = 0;
  }

  step(region: Region, delta: number, mode: number, now: number, continuous = false) {
    if (now - this.#last >= 150) this.reset();
    this.#last = now;
    this.#region ??= region;
    if (this.#region !== region) return 0;
    if (region === "body") return;
    if (continuous) return wheelPixels(delta, mode) / notch;
    if (this.#fraction * delta < 0) this.#fraction = 0;
    this.#fraction += wheelPixels(delta, mode);
    const steps = Math.trunc(this.#fraction / notch);
    this.#fraction -= steps * notch;
    return steps || 0;
  }
}

export function scrub(
  drag: { start: number; turn: number },
  y: number,
  height: number,
  count: number,
) {
  const { start, turn } = drag;
  if (Math.abs(y - start) <= 5) return clamp(turn, 0, count - 1);
  const range = y < start ? turn : count - 1 - turn;
  const distance = y < start ? start - 12 : height - 12 - start;
  return clamp(turn + Math.round(((y - start) * range) / Math.max(1, distance)), 0, count - 1);
}
