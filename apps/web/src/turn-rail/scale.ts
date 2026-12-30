export type Position = { turn: number; ratio: number };

const spacing = 22;

export type ProgressAnchor = Position & { measured: number };

export function progressAt(position: Position, anchor?: ProgressAnchor) {
  const { ratio, turn } = position;
  if (!anchor || anchor.turn !== turn || ratio <= 0 || ratio >= 1) return position;
  const { measured, ratio: prior } = anchor;
  return {
    turn,
    ratio:
      ratio < measured
        ? (prior * ratio) / measured
        : prior + ((1 - prior) * (ratio - measured)) / (1 - measured),
  };
}

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

export function createScale(total: number) {
  const length = spacing * total;
  const offset = (turn: number) => spacing * turn;
  return {
    offset,
    hit(y: number): Position {
      return { turn: clamp(Math.round(y / spacing), 0, total - 1), ratio: 0 };
    },
    frame({ turn, ratio }: Position, height: number, browse?: number) {
      const progress = ratio * spacing;
      const position = offset(turn) + progress;
      const extent = clamp(height - 40, 1, length);
      const pad = (height - extent) / 2;
      const shift =
        browse === undefined
          ? pad + (extent * position) / length - position
          : clamp(browse, height - pad - length, pad);
      const ticks = [];
      for (let i = Math.max(0, Math.ceil(-shift / spacing)); i < total; i++) {
        const top = offset(i) + shift;
        if (top > height) break;
        ticks.push({ turn: i, top });
      }
      return { head: position + shift, offset: shift, progress, ticks, length };
    },
  };
}

export function stepTurn(key: string, turn: number, total: number) {
  const steps: Record<string, number> = {
    ArrowDown: 1,
    ArrowRight: 1,
    ArrowUp: -1,
    ArrowLeft: -1,
    PageDown: 10,
    PageUp: -10,
    Home: -total,
    End: total,
  };
  const step = steps[key];
  return step === undefined ? undefined : clamp(turn + step, 0, total - 1);
}
