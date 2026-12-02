import { useEffect, useId, useRef } from "react";
import type { ActivityDotsPose } from "./activity-state.ts";

export type { ActivityDotsPose };

const TAU = Math.PI * 2;
const DOT_DIAMETER = 5.6;
const SLOTS_X = [-9.5, 0, 9.5] as const;
const TRANSITION_MS = 480;
const STAGGER_MS = 42;
const MIN_STATE_MS = 560;
const MASK_BOX = { x: -22, y: -16, width: 44, height: 32 } as const;

type Dot = {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly opacity: number;
};

type Frame = {
  readonly to?: Frame;
  readonly done?: number;
  readonly sample: (nowMs: number) => readonly Dot[];
};

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const mod = (v: number, m: number) => ((v % m) + m) % m;
const smoothstep = (t: number) => t * t * (3 - 2 * t);
const dot = (x: number, y: number, size: number, opacity: number): Dot => ({
  x,
  y,
  size,
  opacity,
});

const POSES: Readonly<Record<ActivityDotsPose, (sec: number, idx: number) => Dot>> = {
  thinking: (sec, idx) => {
    const phase = (TAU * sec) / 2.1 + (idx * TAU) / 3;
    const depth = Math.cos(phase);
    return dot(
      9 * Math.sin(phase),
      3.8 * Math.sin(2 * phase),
      4.9 + 1.2 * depth,
      0.58 + 0.42 * depth,
    );
  },
  searching: (sec, idx) => {
    const focus = -0.6 + 3.2 * (0.5 - 0.5 * Math.cos((TAU * sec) / 1.8));
    const dist = idx - focus;
    const glow = Math.exp((-dist * dist) / 0.55);
    return dot(
      (SLOTS_X[idx] ?? 0) + 1.4 * dist * Math.exp((-dist * dist) / 1.2),
      0,
      4.2 + 4.2 * glow,
      0.34 + 0.66 * glow,
    );
  },
  running: (sec, idx) => {
    const lag = [0, 0.1, 0.19][idx] ?? 0;
    const step = (sec - lag) / 1.15;
    const angle = TAU * (step + 0.06 * Math.sin(TAU * step)) - Math.PI / 2;
    const scale = [1, 0.8, 0.6][idx] ?? 0.6;
    const alpha = [1, 0.66, 0.38][idx] ?? 0.38;
    return dot(6 * Math.cos(angle), 6 * Math.sin(angle), DOT_DIAMETER * scale, alpha);
  },
  writing: (sec, idx) => {
    const u = mod(sec - 0.09 * idx, 2.2) / 2.2;
    const size = DOT_DIAMETER * ([1, 0.72, 0.5][idx] ?? 0.5);
    const alpha = [1, 0.62, 0.34][idx] ?? 0.34;
    if (u < 0.74) {
      const p = u / 0.74;
      return dot(-8.5 + 17 * p, 3.1 * Math.sin(TAU * 2.5 * p), size, alpha);
    }
    const back = (u - 0.74) / 0.26;
    const arc = Math.sin(Math.PI * back);
    return dot(8.5 - 17 * smoothstep(back), -4.6 * arc, size, alpha * (1 - 0.65 * arc));
  },
  waiting: (sec, idx) => {
    const u = mod(sec, 1.6) / 1.6;
    const swing =
      idx === 0 && u < 0.5
        ? -Math.sin(TAU * u)
        : idx === 2 && u >= 0.5
          ? Math.sin(TAU * (u - 0.5))
          : 0;
    const angle = 0.48 * swing;
    return dot(
      (idx - 1) * 6.4 + 12.2 * Math.sin(angle),
      -12.2 * (1 - Math.cos(angle)),
      DOT_DIAMETER,
      0.48 + 0.52 * Math.abs(swing),
    );
  },
};

function makeFrame(pose: ActivityDotsPose, startMs: number): Frame {
  const fn = POSES[pose];
  return {
    sample: (nowMs: number) => {
      const sec = (nowMs - startMs) / 1000;
      return [fn(sec, 0), fn(sec, 1), fn(sec, 2)];
    },
  };
}

function makeTransition(from: Frame, to: Frame, startMs: number): Frame {
  return {
    to,
    done: startMs + TRANSITION_MS + 2 * STAGGER_MS,
    sample: (nowMs: number) => {
      const a = from.sample(nowMs);
      const b = to.sample(nowMs);
      return [0, 1, 2].map((idx) => {
        const fa = a[idx] ?? dot(0, 0, DOT_DIAMETER, 0.5);
        const fb = b[idx] ?? fa;
        const mix = smoothstep(clamp01((nowMs - startMs - idx * STAGGER_MS) / TRANSITION_MS));
        return dot(
          lerp(fa.x, fb.x, mix),
          lerp(fa.y, fb.y, mix),
          lerp(fa.size, fb.size, mix),
          lerp(fa.opacity, fb.opacity, mix),
        );
      });
    },
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function ActivityDots({
  pose,
  compact = false,
  className,
}: {
  readonly pose: ActivityDotsPose;
  readonly compact?: boolean;
  readonly className?: string;
}) {
  const maskId = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const frameRef = useRef<Frame | null>(null);
  const targetRef = useRef<ActivityDotsPose | null>(null);
  const appliedRef = useRef<ActivityDotsPose | null>(null);
  const nextAllowedRef = useRef(0);
  const delayTimerRef = useRef(0);

  useEffect(() => {
    if (prefersReducedMotion()) {
      frameRef.current = null;
      appliedRef.current = null;
      return;
    }

    const apply = () => {
      delayTimerRef.current = 0;
      const target = targetRef.current;
      if (!target || target === appliedRef.current) return;
      const nowMs = performance.now();
      const next = makeFrame(target, nowMs);
      frameRef.current = frameRef.current ? makeTransition(frameRef.current, next, nowMs) : next;
      appliedRef.current = target;
      nextAllowedRef.current = nowMs + MIN_STATE_MS;
    };

    targetRef.current = pose;
    if (delayTimerRef.current === 0) {
      const wait = nextAllowedRef.current - performance.now();
      if (wait <= 0) apply();
      else delayTimerRef.current = window.setTimeout(apply, wait);
    }

    return () => {
      if (delayTimerRef.current !== 0) {
        window.clearTimeout(delayTimerRef.current);
        delayTimerRef.current = 0;
      }
    };
  }, [pose]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || prefersReducedMotion()) return;
    const circles = Array.from(svg.querySelectorAll("circle"));
    let raf = 0;

    const tick = (nowMs: number) => {
      raf = window.requestAnimationFrame(tick);
      let frame = frameRef.current;
      if (!frame) return;
      if (frame.to && frame.done !== undefined && nowMs >= frame.done) {
        frame = frame.to;
        frameRef.current = frame;
      }
      const dots = [...frame.sample(nowMs)].sort((a, b) => a.opacity - b.opacity);
      for (let i = 0; i < circles.length; i += 1) {
        const circle = circles[i];
        const d = dots[i];
        if (!circle || !d) continue;
        circle.setAttribute("cx", d.x.toFixed(2));
        circle.setAttribute("cy", d.y.toFixed(2));
        circle.setAttribute("r", (d.size / 2).toFixed(2));
        circle.setAttribute("fill", `rgba(255,255,255,${d.opacity.toFixed(3)})`);
      }
    };

    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, []);

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      viewBox="-13 -3.5 26 7"
      className={className ? `ev-activity-dots ${className}` : "ev-activity-dots"}
      data-compact={compact || undefined}
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" {...MASK_BOX}>
        {SLOTS_X.map((x) => (
          <circle key={x} cx={x} cy={0} r={DOT_DIAMETER / 2} fill="rgba(255,255,255,0.65)" />
        ))}
      </mask>
      <rect {...MASK_BOX} fill="currentColor" mask={`url(#${maskId})`} />
    </svg>
  );
}
