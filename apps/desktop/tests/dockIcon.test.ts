import { expect, test } from "bun:test";
import { createDockIcon } from "../src/main/dockIcon";

function dock(dark: boolean) {
  const shown: string[] = [];
  let updated = () => {};
  const theme = {
    shouldUseDarkColors: dark,
    on: (_event: "updated", listener: () => void) => {
      updated = listener;
    },
  };
  const icon = createDockIcon({
    theme,
    decode: (url) => ({ url, isEmpty: () => url === "" }),
    show: ({ url }) => shown.push(url),
  });
  const turn = (to: boolean) => {
    theme.shouldUseDarkColors = to;
    updated();
  };
  return { icon, shown, turn };
}

test("shows the icon for the theme, and swaps it when the theme changes", () => {
  const { icon, shown, turn } = dock(true);
  icon.set({ light: "white", dark: "black" });
  turn(false);
  turn(true);
  expect(shown).toEqual(["black", "white", "black"]);
});

test("a theme change before any icon is drawn shows nothing, then the right one", () => {
  const { icon, shown, turn } = dock(true);
  turn(false);
  expect(shown).toEqual([]);
  icon.set({ light: "white", dark: "black" });
  expect(shown).toEqual(["white"]);
});

test("sets the Dock only when its picture changes, and never to an empty one", () => {
  const { icon, shown, turn } = dock(false);
  icon.set({ light: "28", dark: "28 dark" });
  turn(false);
  icon.set({ light: "28", dark: "28 dark" });
  icon.set({ light: "", dark: "" });
  icon.set({ light: "29", dark: "29 dark" });
  expect(shown).toEqual(["28", "29"]);
});
