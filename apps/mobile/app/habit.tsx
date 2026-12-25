import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { useApp } from "../src/lib/app";
import { HabitSheet } from "../src/sheets/HabitSheet";

// /habit makes a new habit; /habit?uuid=… edits one.
export default function HabitRoute() {
  const { uuid } = useLocalSearchParams<{ uuid?: string }>();
  const { data } = useApp();
  const habit = data.habits.find((row) => row.uuid === uuid);
  const missing = uuid !== undefined && !habit;
  useEffect(() => {
    if (data.loaded && missing) router.back();
  }, [data.loaded, missing]);
  if (missing) return null;
  return <HabitSheet key={uuid ?? "new"} habit={habit} />;
}
