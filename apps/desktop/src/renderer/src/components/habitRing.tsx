import type { DayStatus } from "@cal/domain";
import { type habitColors, ringDash, ringDot } from "@cal/theme";
import { Check } from "lucide-react";

/*
 * The habit rings the day strip's chips and the sidebar's habit rows draw, so the two
 * always agree. `color` is the habit's ring colour (`habitColors(hueFor(habit),
 * mode).ring`); `status` is the day's DayStatus, or "future" for days not yet reached;
 * `segments` splits the ring into one arc per time for a times-a-day habit (see
 * habitDay in @cal/domain).
 */

const STROKE = 1.5;
// The space between two arcs of a split ring, in px along the ring.
const GAP = 2;

/**
 * The stroke of a habit ring inside an svg `size` wide: with `segments` > 1, that many
 * arcs starting at 12 o'clock, the first `fraction` of them in `lit`; otherwise one
 * ring in `unlit` with the progress arc over it. A paused or covered day always
 * uses its own pattern for the track, even for a times-a-day habit.
 */
export function RingStroke({
  size,
  r,
  fraction,
  segments,
  lit,
  unlit,
  status,
}: {
  size: number;
  r: number;
  fraction: number;
  segments: number;
  lit: string;
  unlit: string;
  status: DayStatus | "future";
}) {
  const c = 2 * Math.PI * r;
  const circle = {
    cx: size / 2,
    cy: size / 2,
    r,
    fill: "none",
    strokeWidth: STROKE,
    transform: `rotate(-90 ${size / 2} ${size / 2})`,
  };
  const paused = status === "paused" ? ringDash(c) : undefined;
  const covered = status === "covered" ? ringDot(c) : undefined;
  if (segments > 1 && !paused && !covered) {
    const arc = c / segments - GAP;
    const done = Math.round(fraction * segments);
    return Array.from({ length: segments }, (_, index) => (
      <circle
        // biome-ignore lint/suspicious/noArrayIndexKey: the arcs are their positions.
        key={index}
        {...circle}
        stroke={index < done ? lit : unlit}
        strokeDasharray={`${arc} ${c - arc}`}
        strokeDashoffset={-(index * (c / segments) + GAP / 2)}
      />
    ));
  }
  return (
    <>
      <circle
        {...circle}
        stroke={paused ? "var(--cal-ink-3)" : unlit}
        strokeDasharray={paused?.dashArray ?? covered?.dashArray}
        strokeDashoffset={paused?.dashOffset}
        strokeLinecap={covered ? "round" : "butt"}
      />
      {fraction > 0 && (
        <circle
          {...circle}
          stroke={lit}
          strokeDasharray={`${c * fraction} ${c}`}
          strokeLinecap="round"
        />
      )}
    </>
  );
}

// A 12px progress ring; done shows a check, covered days dots, pauses dashes, future days a faint one.
export function HabitRing({
  fraction,
  status,
  color,
  segments = 1,
}: {
  fraction: number;
  status: DayStatus | "future";
  color: string;
  segments?: number;
}) {
  if (fraction >= 1) {
    return (
      <span
        className="flex h-3 w-3 shrink-0 items-center justify-center rounded-full text-white"
        style={{ background: color }}
      >
        <Check size={8} strokeWidth={2.5} absoluteStrokeWidth />
      </span>
    );
  }
  const quiet = status !== "open";
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="shrink-0">
      <RingStroke
        size={12}
        r={4.75}
        fraction={fraction}
        segments={segments}
        lit={color}
        // Part-way, the rest of the ring steps back so the progress reads.
        unlit={quiet || fraction > 0 ? "var(--cal-edge-strong)" : color}
        status={status}
      />
    </svg>
  );
}

// A weekly quota's progress as dots, one per time owed, the first `count` in `color`.
export function QuotaPips({
  count,
  total,
  color,
}: {
  count: number;
  total: number;
  color: string;
}) {
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-0.5">
      {Array.from({ length: total }, (_, index) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: the dots are their positions.
          key={index}
          className="h-1 w-1 rounded-full"
          style={{ background: index < count ? color : "var(--cal-edge-strong)" }}
        />
      ))}
    </span>
  );
}

// Compact columns put a habit initial inside a 16px ring.
export function InitialRing({
  letter,
  fraction,
  segments,
  status,
  colors,
}: {
  letter: string;
  fraction: number;
  segments: number;
  status: DayStatus | "future";
  colors: ReturnType<typeof habitColors>;
}) {
  const text = "relative text-[9px] leading-none font-semibold";
  if (fraction >= 1) {
    return (
      <span
        className="flex h-4 w-4 items-center justify-center rounded-full text-white"
        style={{ background: colors.badge }}
      >
        <span className={text}>{letter}</span>
      </span>
    );
  }
  const quiet = status !== "open";
  return (
    <span
      className="relative flex h-4 w-4 items-center justify-center"
      style={{
        color: status === "paused" ? "var(--cal-ink-3)" : quiet ? colors.initial : colors.label,
      }}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className="absolute inset-0">
        <RingStroke
          size={16}
          r={7.25}
          fraction={fraction}
          segments={segments}
          lit={colors.ring}
          unlit={quiet || fraction > 0 ? colors.track : colors.ring}
          status={status}
        />
      </svg>
      <span className={text}>{letter}</span>
    </span>
  );
}
