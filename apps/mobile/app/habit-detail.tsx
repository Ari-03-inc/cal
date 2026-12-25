import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { HabitDetailSheet } from "../src/habits/HabitDetailSheet";
import { useApp } from "../src/lib/app";

// /habit-detail?uuid=… shows a habit's history. Screenshot scenes find one by `title`,
// since fixture ids change every run.
export default function HabitDetailRoute() {
  const { uuid, title } = useLocalSearchParams<{ uuid?: string; title?: string }>();
  const { data } = useApp();
  const habit = data.habits.find((row) => (uuid ? row.uuid === uuid : row.title === title));
  useEffect(() => {
    if (data.loaded && !habit) router.back();
  }, [data.loaded, habit]);
  return habit ? <HabitDetailSheet habit={habit} /> : null;
}
