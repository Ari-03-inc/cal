import { useActions } from "@cal/app-core";
import { addDays, type Habit, habitDay } from "@cal/domain";
import { habitColors } from "@cal/theme";
import { ChevronDown, ChevronUp, History } from "lucide-react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useApp } from "../lib/app";
import { hueFor } from "../lib/data";
import { useColors } from "../lib/theme";
import { Ring } from "../ui/controls";

/*
 * "Yesterday · 2 open" above the habits, for `habits` missed the day before. It expands to
 * log or skip each one; the list drops the card with the last.
 */
export function YesterdayCard({ habits }: { habits: readonly Habit[] }) {
  const { data, habitToday, mode } = useApp();
  const colors = useColors();
  const actions = useActions();
  const [open, setOpen] = useState(false);
  const yesterday = addDays(habitToday, -1);
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <View className="mx-4 mb-3 rounded-lg bg-canvas">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="min-h-11 flex-row items-center gap-3 px-4 active:opacity-60"
      >
        <History size={18} color={colors["ink-3"]} strokeWidth={1.5} absoluteStrokeWidth />
        <Text className="flex-1 text-body text-ink-2" style={{ fontVariant: ["tabular-nums"] }}>
          Yesterday · {habits.length} open
        </Text>
        <Chevron size={18} color={colors["ink-3"]} strokeWidth={1.5} absoluteStrokeWidth />
      </Pressable>
      {open &&
        habits.map((habit) => {
          const { fraction, segments, next } = habitDay(data.logFor(habit), yesterday);
          return (
            <View key={habit.uuid} className="ml-4 flex-row items-center border-t border-grid">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Log ${habit.title} for yesterday`}
                onPress={() => void actions.logHabit(habit.uuid, yesterday, next)}
                className="min-h-11 min-w-0 flex-1 flex-row items-center gap-3 active:opacity-60"
              >
                <Ring
                  fraction={fraction}
                  color={habitColors(hueFor(habit), mode).ring}
                  size={20}
                  segments={segments}
                />
                <Text className="flex-1 text-body text-ink" numberOfLines={1}>
                  {habit.title}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Skip ${habit.title} yesterday`}
                onPress={() => void actions.skipHabit(habit.uuid, yesterday)}
                className="h-11 justify-center px-4 active:opacity-60"
              >
                <Text className="text-body text-ink-3">Skip</Text>
              </Pressable>
            </View>
          );
        })}
    </View>
  );
}
