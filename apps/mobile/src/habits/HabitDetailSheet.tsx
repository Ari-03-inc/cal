import { type Habit, habitStats, streakLabel } from "@cal/domain";
import { router } from "expo-router";
import { ScrollView, Text, View } from "react-native";
import { useApp } from "../lib/app";
import { Button, HeaderAction, SheetHeader } from "../ui/controls";
import { HabitHeatmap } from "./HabitHeatmap";

// A habit's history: its strength, streak and total over a year of days.
export function HabitDetailSheet({ habit }: { habit: Habit }) {
  const { data, habitToday } = useApp();
  const log = data.logFor(habit);
  const stats = habitStats(log, habitToday);
  const { uuid } = habit;
  return (
    <View className="flex-1 bg-sidebar">
      <SheetHeader
        title={habit.title}
        right={<HeaderAction title="Done" bold onPress={() => router.back()} />}
      />
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 40 }}
      >
        <View className="w-full max-w-[560px] gap-4 self-center">
          <View className="flex-row rounded-lg bg-canvas py-4">
            <Stat value={`${Math.round(stats.score * 100)}%`} label="Strength" />
            <Stat value={streakLabel(stats)} label="Streak" />
            <Stat value={String(stats.total)} label="Total" />
          </View>
          <View className="rounded-lg bg-canvas py-4 pl-4">
            <HabitHeatmap log={log} />
          </View>
          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                title="Edit"
                onPress={() => router.push({ pathname: "/habit", params: { uuid } })}
              />
            </View>
            <View className="flex-1">
              <Button
                title="Pause"
                onPress={() => router.push({ pathname: "/pause", params: { habitUuid: uuid } })}
              />
            </View>
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <View accessible className="flex-1 items-center gap-0.5">
      <Text
        className="text-title-2 font-semibold text-ink"
        style={{ fontVariant: ["tabular-nums"] }}
      >
        {value}
      </Text>
      <Text className="text-small text-ink-3">{label}</Text>
    </View>
  );
}
