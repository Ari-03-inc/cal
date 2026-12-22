import type { Mode } from "@cal/theme";
import { ActionSheetIOS } from "react-native";
import type { ActionItem } from "./actionSheet";

export function showActionSheet(title: string, items: readonly ActionItem[], mode: Mode) {
  ActionSheetIOS.showActionSheetWithOptions(
    {
      title,
      options: [...items.map((item) => item.label), "Cancel"],
      cancelButtonIndex: items.length,
      userInterfaceStyle: mode,
    },
    (index) => items[index]?.run(),
  );
}
