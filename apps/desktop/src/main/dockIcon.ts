import type { DockIcons } from "../shared/api";

type DockIconOptions<Icon> = {
  // Electron's nativeTheme: Cal's theme setting, or the Mac's when it follows that.
  theme: {
    readonly shouldUseDarkColors: boolean;
    on(event: "updated", listener: () => void): void;
  };
  decode: (dataUrl: string) => Icon;
  show: (icon: Icon) => void;
};

// Keeps the Dock icon that suits the theme on show, from the pair a window last drew.
export function createDockIcon<Icon extends { isEmpty(): boolean }>({
  theme,
  decode,
  show,
}: DockIconOptions<Icon>) {
  let icons: DockIcons | undefined;
  let shown: string | undefined;

  const update = () => {
    const dataUrl = icons?.[theme.shouldUseDarkColors ? "dark" : "light"];
    // "updated" also fires for changes that leave the mode alone (contrast, transparency).
    if (typeof dataUrl !== "string" || dataUrl === shown) return;
    const icon = decode(dataUrl);
    if (icon.isEmpty()) return;
    show(icon);
    shown = dataUrl;
  };
  theme.on("updated", update);

  return {
    set(next: DockIcons) {
      icons = next;
      update();
    },
  };
}
