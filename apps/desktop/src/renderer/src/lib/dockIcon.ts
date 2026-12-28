import type { Mode } from "@cal/theme";
import type { DockIcons } from "../../../shared/api";

/*
 * Cal's Dock icon, drawn on a canvas while the app runs. It is the bundle's "Option C"
 * icon (scripts/build-icons.ts): an amber calendar tile with a header bar that blends
 * with the Dock, white in light mode and near-black in dark mode. Plain, the tile reads
 * "31" under two binder pills; with a date, the header names the weekday and the tile
 * shows the day of the month, like Apple Calendar's icon.
 */

// The canvas, and the margin macOS leaves round a Dock icon, in pixels.
const SIZE = 512;
const INSET = 52;
// The design is laid out on the bundle icon's 256-unit grid.
const GRID = 256;
const HEADER = 60;

// The widest a weekday may run in the header, and its largest size, in grid units.
const WEEKDAY_WIDTH = 204;
const WEEKDAY_SIZE = 46;

type Palette = {
  header: string;
  // Binder pills, and the weekday's text, on the header.
  accent: string;
  rim: string;
};

const PALETTES: Record<Mode, Palette> = {
  light: { header: "#ffffff", accent: "#d97706", rim: "rgba(255, 255, 255, 0.45)" },
  dark: { header: "#18181b", accent: "#f59e0b", rim: "rgba(24, 24, 27, 0.36)" },
};

// What the icon shows instead of "31": the day of the month under its weekday.
export type DockDateLabel = { weekday: string; day: string };

const weekdayName = new Intl.DateTimeFormat(undefined, { weekday: "short" });

export const dockDateLabel = (date: Date): DockDateLabel => ({
  weekday: weekdayName.format(date).toUpperCase(),
  day: String(date.getDate()),
});

// A font at `size` grid units in the Mac's system face, as the bundle icon uses.
const font = (size: number) => `600 ${size}px system-ui, -apple-system, sans-serif`;

// Draws `text` at `size`, centred on `x` with its glyphs' optical middle at `y`.
function drawCentred(
  draw: CanvasRenderingContext2D,
  text: string,
  size: number,
  x: number,
  y: number,
  tracking = 0,
) {
  draw.font = font(size);
  draw.letterSpacing = `${tracking}px`;
  draw.textAlign = "left";
  draw.textBaseline = "alphabetic";
  const metrics = draw.measureText(text);
  // Trailing tracking widens the measured box without a glyph in it.
  const width = metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight - tracking;
  const height = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;
  draw.fillText(
    text,
    x - width / 2 + metrics.actualBoundingBoxLeft,
    y + height / 2 - metrics.actualBoundingBoxDescent,
  );
}

// The size at which `text` fits `width`, from `size` down.
function fitted(draw: CanvasRenderingContext2D, text: string, size: number, width: number) {
  draw.font = font(size);
  draw.letterSpacing = "0px";
  const measured = draw.measureText(text).width;
  return measured > width ? Math.floor((size * width) / measured) : size;
}

/**
 * Cal's icon for `mode` as a PNG data URL: with `date`, its weekday and day; without,
 * the plain "31". Undefined when the canvas can't draw (never in Electron).
 */
export function drawDockIcon(mode: Mode, date?: DockDateLabel) {
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const draw = canvas.getContext("2d");
  if (!draw) return undefined;
  const palette = PALETTES[mode];

  const side = SIZE - INSET * 2;
  draw.translate(INSET, INSET);
  draw.scale(side / GRID, side / GRID);

  // The tile: the bottom page's darker edge shows under the body's rounder corners.
  draw.beginPath();
  draw.roundRect(0, 0, GRID, GRID, 56);
  draw.clip();
  draw.fillStyle = "#b45309";
  draw.fillRect(0, 0, GRID, GRID);
  const amber = draw.createLinearGradient(0, 0, 0, 240);
  amber.addColorStop(0, "#f59e0b");
  amber.addColorStop(1, "#d97706");
  draw.fillStyle = amber;
  draw.beginPath();
  draw.roundRect(0, 0, GRID, 240, 46);
  draw.fill();

  // The header bar, in the Dock's own colour.
  draw.fillStyle = palette.header;
  draw.fillRect(0, 0, GRID, HEADER);
  draw.fillStyle = palette.accent;
  if (date) {
    const size = fitted(draw, date.weekday, WEEKDAY_SIZE, WEEKDAY_WIDTH);
    drawCentred(draw, date.weekday, size, GRID / 2, HEADER / 2 + 1);
  } else {
    for (const x of [72, 166]) {
      draw.beginPath();
      draw.roundRect(x, 18, 18, 26, 9);
      draw.fill();
    }
  }

  // The number, centred in the body below the header.
  draw.fillStyle = "#ffffff";
  drawCentred(draw, date?.day ?? "31", 130, GRID / 2, 151, -4);

  // A thin rim just inside the tile's edge.
  draw.strokeStyle = palette.rim;
  draw.lineWidth = 8;
  draw.beginPath();
  draw.roundRect(4, 4, 248, 248, 52);
  draw.stroke();

  return canvas.toDataURL("image/png");
}

// Both modes' icons, for main to choose between (window.cal.setDockIcon).
export function drawDockIcons(date?: DockDateLabel): DockIcons | undefined {
  const light = drawDockIcon("light", date);
  const dark = drawDockIcon("dark", date);
  return light && dark ? { light, dark } : undefined;
}
