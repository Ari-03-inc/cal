// Center the first dash on the circle's start (12 o'clock). Use butt caps.
export function ringDash(circumference: number, large = false) {
  const count = Math.max(4, Math.round(circumference / (large ? 8 : 5)));
  const period = circumference / count;
  const dash = 0.6 * period;
  const gap = 0.4 * period;
  return {
    count,
    dash,
    gap,
    dashArray: `${dash.toFixed(2)} ${gap.toFixed(2)}`,
    dashOffset: dash / 2,
  };
}

// Round caps turn a very short stroke into a dot.
export function ringDot(circumference: number) {
  const count = Math.max(6, Math.round(circumference / 3.3));
  const gap = circumference / count - 0.01;
  return { count, dashArray: `0.01 ${gap.toFixed(2)}` };
}
