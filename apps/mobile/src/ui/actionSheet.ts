import type { Mode } from "@cal/theme";
import { Alert } from "react-native";

export interface ActionItem {
  label: string;
  run: () => void;
}

// A menu of actions and Cancel. iOS shows a native action sheet (actionSheet.ios.ts);
// elsewhere it's an alert.
export function showActionSheet(title: string, items: readonly ActionItem[], _mode: Mode) {
  Alert.alert(title, undefined, [
    ...items.map(({ label, run }) => ({ text: label, onPress: run })),
    { text: "Cancel", style: "cancel" },
  ]);
}
