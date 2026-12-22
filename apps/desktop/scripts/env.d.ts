import type { AccountSettings, DeviceSettings } from "@cal/app-core";
import type { MeetingsBridge } from "../src/shared/meetings";

// The fixture-mode hook the renderer exposes (see renderer/src/main.tsx).
declare global {
  // Fixture mode's handle on the capture panel in the main process (main/capture.ts).
  var calCapture: { show(): void; hide(): void } | undefined;
  // What fixture mode would have opened outside Cal: calls joined (main/index.ts).
  var calOpened: string[] | undefined;
  // What the menu bar item shows in fixture mode, which draws none (main/desk.ts).
  var calDesk: { record: { title: string; items: string[]; notices: string[] } } | undefined;
  interface Window {
    cal: { meetings: MeetingsBridge };
    calTest?: {
      device(): DeviceSettings;
      seed(settings: {
        account?: Partial<AccountSettings>;
        device?: Partial<DeviceSettings>;
      }): Promise<void>;
    };
  }
}
