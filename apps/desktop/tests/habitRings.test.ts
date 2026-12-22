import { describe, expect, test } from "bun:test";
import { colors, contrast, fromHex, habitColors, ringDash, ringDot } from "@cal/theme";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ringLabels } from "../src/renderer/src/components/grid/habitLabels";
import { HabitRing, InitialRing } from "../src/renderer/src/components/habitRing";
import { HUES } from "../src/renderer/src/lib/data";

test("only open days use the habit color for an empty ring", () => {
  for (const status of ["open", "off", "paused", "covered", "future", "missed"] as const) {
    const ring = renderToStaticMarkup(
      createElement(HabitRing, { fraction: 0, status, color: "red" }),
    );
    const stroke =
      status === "open"
        ? "red"
        : status === "paused"
          ? "var(--cal-ink-3)"
          : "var(--cal-edge-strong)";
    expect(ring).toContain(`stroke="${stroke}"`);
  }
});

// Compact habit rings: the letter each ring shows, and that it reads on every hue.

describe("ringLabels", () => {
  test("distinct initials stay one letter", () => {
    expect(ringLabels(["Gym", "Read", "Meditate"])).toEqual(["G", "R", "M"]);
  });

  test("a shared initial grows to the two-letter prefix", () => {
    expect(ringLabels(["Read", "Run", "Gym"])).toEqual(["Re", "Ru", "G"]);
  });

  test("never more than two characters, even when two still clash", () => {
    expect(ringLabels(["Reading", "Read aloud"])).toEqual(["Re", "Re"]);
  });

  test("ignores case and spaces, and keeps emoji whole", () => {
    expect(ringLabels(["morning run", "Meditate"])).toEqual(["Mo", "Me"]);
    expect(ringLabels(["🏋️ Gym", "Read"])).toEqual(["🏋️", "R"]);
  });
});

describe("compact ring colors", () => {
  const white = fromHex("#ffffff");
  for (const mode of ["light", "dark"] as const) {
    test(`letters reach 4.5:1 on every habit hue in ${mode} mode`, () => {
      for (const hue of HUES) {
        const ring = habitColors(hue, mode);
        // Done: white on the filled ring. Otherwise the hue's letter on the canvas.
        expect(contrast(white, fromHex(ring.badge))).toBeGreaterThanOrEqual(4.5);
        expect(contrast(fromHex(ring.label), colors.canvas[mode])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(fromHex(ring.initial), colors.canvas[mode])).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});

for (const [size, radius, count] of [
  [12, 4.75, 6],
  [16, 7.25, 9],
] as const) {
  const circumference = 2 * Math.PI * radius;
  const palette = habitColors(255, "light");
  const render = (status: "paused" | "covered", fraction = 0) => {
    const props = { status, fraction, segments: 3 };
    return renderToStaticMarkup(
      size === 12
        ? createElement(HabitRing, { ...props, color: palette.ring })
        : createElement(InitialRing, { ...props, letter: "R", colors: palette }),
    );
  };

  test(`${size}px paused rings have ${count} neutral dashes under partial progress`, () => {
    const dash = ringDash(circumference);
    expect(dash.count).toBe(count);
    const html = render("paused", 1 / 3);
    expect(html).toContain('stroke="var(--cal-ink-3)"');
    expect(html).toContain(`stroke-dasharray="${dash.dashArray}"`);
    expect(html).toContain(`stroke-dashoffset="${dash.dashOffset}"`);
    expect(html).toContain('stroke-linecap="butt"');
    expect(html).toContain(`stroke="${palette.ring}"`);
    if (size === 16) expect(html).toContain("color:var(--cal-ink-3)");
    expect(render("paused", 1)).not.toContain("stroke-dasharray");
  });

  test(`${size}px covered rings use quiet dots`, () => {
    const html = render("covered");
    expect(html).toContain(`stroke-dasharray="${ringDot(circumference).dashArray}"`);
    expect(html).toContain('stroke-linecap="round"');
    expect(html).toContain(`stroke="${size === 12 ? "var(--cal-edge-strong)" : palette.track}"`);
  });
}
