export type Position = { turn: number; ratio: number };

const spacing = 22;

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

export function createScale(total: number, heights: ReadonlyMap<number, number>) {
  let extra = 0;
  const additions = [...heights]
    .filter(([turn, height]) => turn >= 0 && turn < total && height > 200)
    .sort(([a], [b]) => a - b)
    .map(([turn, height]) => {
      const excess = height - 200;
      extra += Math.round((170 * excess) / (3000 + excess));
      return { turn, extra };
    });

  function offset(turn: number) {
    let lo = 0;
    let hi = additions.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((additions[mid]?.turn ?? Infinity) < turn) lo = mid + 1;
      else hi = mid;
    }
    return spacing * turn + (additions[lo - 1]?.extra ?? 0);
  }

  function locate(y: number) {
    let lo = 0;
    let hi = total;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (offset(mid) <= y) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  const length = offset(total);
  return {
    offset,
    hit(y: number): Position {
      const turn = locate(y);
      const start = offset(turn);
      const gap = offset(turn + 1) - start;
      const ratio = clamp((y - start) / gap, 0, 1);
      const snap = gap >= 42 ? 9 / gap : 0.5;
      if (turn + 1 < total && ratio >= 1 - snap) return { turn: turn + 1, ratio: 0 };
      return { turn, ratio: ratio <= snap || gap < 42 ? 0 : ratio };
    },
    frame({ turn, ratio }: Position, height: number) {
      const start = offset(turn);
      const progress = ratio * (offset(turn + 1) - start);
      const position = start + progress;
      const extent = clamp(height - 40, 1, length);
      const fraction = total * spacing > extent ? (turn + ratio) / total : position / length;
      const head = (height - extent) / 2 + extent * fraction;
      const shift = head - position;
      const ticks = [];
      for (let i = locate(-shift); i < total; i++) {
        const top = offset(i) + shift;
        if (top > height + 1) break;
        if (top >= -1) ticks.push({ turn: i, top });
      }
      return { head, offset: shift, progress, ticks, length };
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
