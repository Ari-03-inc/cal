import { activeHabits, useActions } from "@cal/app-core";
import {
  dayRange,
  dayStatuses,
  type Habit,
  habitDay,
  habitProgress,
  habitStats,
  missedYesterday,
  scheduledWeekdays,
  startOfWeek,
  weekday,
} from "@cal/domain";
import { habitColors } from "@cal/theme";
import { LegendList } from "@legendapp/list/react-native";
import { router } from "expo-router";
import { Flame, Pause, Plus, Repeat } from "lucide-react-native";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { SidebarToggle } from "../ipad/SidebarToggle";
import { useApp } from "../lib/app";
import { hueFor } from "../lib/data";
import { useColors } from "../lib/theme";
import { formatMonthDay } from "../lib/time";
import { Button, Ring } from "../ui/controls";
import { pauseCaption, preferredPause, useHabitMenu } from "./habitMenu";
import { YesterdayCard } from "./YesterdayCard";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const streakSuffix = { day: "", week: " wk", month: " mo" };

/*
 * Today's habits (PLAN §5.4): a large ring per habit that logs today (one more time
 * per tap for a times-a-day habit; a long press takes one back), its schedule and
 * progress with the period named, the streak and Loop's habit strength, and this
 * week's days as small rings. A tap on one logs that day, up to today; a long press opens
 * the menu for that day, coming days included. A tap on the rest of a card
 * opens the habit's history, and a long press today's menu. Habits missed yesterday wait
 * in a row above the cards.
 */
export function HabitList({
  topInset = 0,
  bottomInset = 0,
  toggle,
}: {
  topInset?: number;
  bottomInset?: number;
  // The iPad pane: the sidebar toggle and a pane-sized title instead of the large one.
  toggle?: boolean;
}) {
  const { data, habitToday: today, mode } = useApp();
  const colors = useColors();
  const actions = useActions();
  const openMenu = useHabitMenu();
  const habits = activeHabits(data.habits);
  const missed = missedYesterday(habits, data.logFor, today);
  const global = data.pauses.find(
    (row) => !row.habit_uuid && row.start_date <= today && today <= row.end_date,
  );
  const week = dayRange(startOfWeek(today, data.weekStart), 7);

  const actionButtons = (
    <View className="flex-row">
      <IconButton label="Pause Habits" onPress={() => router.push("/pause")}>
        <Pause size={22} color={colors.accent} strokeWidth={1.5} absoluteStrokeWidth />
      </IconButton>
      <IconButton label="New Habit" onPress={() => router.push("/habit")}>
        <Plus size={24} color={colors.accent} strokeWidth={1.5} absoluteStrokeWidth />
      </IconButton>
    </View>
  );

  return (
    <LegendList
      data={habits}
      keyExtractor={(habit) => habit.uuid}
      estimatedItemSize={92}
      recycleItems
      contentContainerStyle={{ paddingTop: topInset + 8, paddingBottom: bottomInset + 32 }}
      ListHeaderComponent={
        <>
          {toggle ? (
            <View className="flex-row items-center gap-2.5 pb-2 pl-2 pr-2 pt-2">
              <SidebarToggle />
              <Repeat size={24} color={colors.accent} strokeWidth={1.5} absoluteStrokeWidth />
              <Text className="flex-1 text-title-2 font-semibold text-ink">Habits</Text>
              {actionButtons}
            </View>
          ) : (
            <View className="flex-row items-center pb-3 pl-5 pr-2">
              <Text className="flex-1 text-title-1 font-bold text-ink">Habits</Text>
              {actionButtons}
            </View>
          )}
          {global && (
            <View className="mx-4 mb-3 flex-row items-center rounded-lg bg-canvas pl-4">
              <Pressable
                accessibilityRole="button"
                accessibilityHint="Edits the pause"
                onPress={() =>
                  router.push({ pathname: "/pause", params: { pauseUuid: global.uuid } })
                }
                className="min-h-14 min-w-0 flex-1 flex-row items-center gap-3 py-2 active:opacity-60"
              >
                <Pause size={18} color={colors["ink-3"]} strokeWidth={1.5} absoluteStrokeWidth />
                <View className="min-w-0 flex-1">
                  <Text
                    className="text-body font-medium text-ink"
                    style={{ fontVariant: ["tabular-nums"] }}
                    numberOfLines={1}
                  >
                    Paused until {formatMonthDay(global.end_date)}
                  </Text>
                  {global.label && (
                    <Text className="text-small text-ink-3" numberOfLines={1}>
                      {global.label}
                    </Text>
                  )}
                </View>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => void actions.resumeHabits(today)}
                className="h-11 justify-center px-4 active:opacity-60"
              >
                <Text className="text-body font-medium text-accent">Resume</Text>
              </Pressable>
            </View>
          )}
          {missed.length > 0 && <YesterdayCard habits={missed} />}
        </>
      }
      ListEmptyComponent={
        <View className="items-center gap-4 px-8 pt-16">
          <Text className="text-center text-body text-ink-2">No habits yet</Text>
          <Button title="New Habit" kind="primary" onPress={() => router.push("/habit")} />
        </View>
      }
      renderItem={({ item: habit }) => {
        const log = data.logFor(habit);
        const { done, fraction, segments, next, less } = habitDay(log, today);
        const stats = habitStats(log, today);
        const statuses = dayStatuses(log, week[0] ?? today, today);
        const palette = habitColors(hueFor(habit), mode);
        const pause = done ? undefined : preferredPause(log, today);
        // An all-habits pause is on the card at the top, not repeated on each habit.
        const progress = pause
          ? pause.habit_uuid && pauseCaption(pause)
          : habitProgress(log, today);
        const menu = () => openMenu(habit, today);
        const open = () => router.push({ pathname: "/habit-detail", params: { uuid: habit.uuid } });
        return (
          // Not one element for VoiceOver, which would hide the rings; the title opens its history.
          <Pressable
            accessible={false}
            onPress={open}
            onLongPress={menu}
            className="mx-4 mb-3 rounded-lg bg-canvas px-4 py-3"
          >
            <View className="flex-row items-center gap-3">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ checked: done }}
                accessibilityLabel={`${habit.title}, ${done ? "done" : pause ? "paused" : "not done"} today`}
                onPress={() => void actions.logHabit(habit.uuid, today, next)}
                onLongPress={() => void actions.logHabit(habit.uuid, today, less)}
                hitSlop={6}
                className="h-11 w-11 items-center justify-center"
              >
                <Ring
                  fraction={fraction}
                  status={statuses.get(today)}
                  color={palette.ring}
                  size={36}
                  segments={segments}
                />
              </Pressable>
              <View
                accessible
                accessibilityRole="button"
                accessibilityHint="Opens the habit's history"
                onAccessibilityTap={open}
                accessibilityActions={[{ name: "menu", label: "Skip or Pause" }]}
                onAccessibilityAction={menu}
                className="min-w-0 flex-1"
              >
                <Text
                  className={`text-body font-medium ${pause ? "text-ink-3" : "text-ink"}`}
                  numberOfLines={1}
                >
                  {habit.title}
                </Text>
                <Text
                  className="text-small text-ink-3"
                  style={{ fontVariant: ["tabular-nums"] }}
                  numberOfLines={1}
                >
                  {scheduleLabel(habit)}
                  {progress && ` · ${progress}`}
                </Text>
              </View>
              <View className="items-end">
                <View className="flex-row items-center gap-1">
                  <Flame
                    size={14}
                    color={stats.streak > 0 ? colors.warning : colors["ink-3"]}
                    strokeWidth={1.5}
                    absoluteStrokeWidth
                  />
                  <Text
                    className="text-body font-semibold text-ink"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {stats.streak}
                    {streakSuffix[stats.streakUnit]}
                  </Text>
                </View>
                <Text className="text-caption text-ink-3" style={{ fontVariant: ["tabular-nums"] }}>
                  {Math.round(stats.score * 100)}% strength
                </Text>
              </View>
            </View>
            <View className="mt-3 flex-row justify-between pl-1 pr-1">
              {week.map((day) => {
                const each = habitDay(log, day);
                const status =
                  day > today
                    ? !each.done && log.isPaused(day)
                      ? "paused"
                      : "future"
                    : (statuses.get(day) ?? "open");
                return (
                  <Pressable
                    key={day}
                    accessibilityRole="button"
                    accessibilityLabel={day}
                    accessibilityActions={[{ name: "menu", label: "Skip or Pause" }]}
                    onAccessibilityAction={() => openMenu(habit, day)}
                    // Coming days can be skipped or paused, but not logged.
                    onPress={
                      day > today
                        ? undefined
                        : () => void actions.logHabit(habit.uuid, day, each.next)
                    }
                    onLongPress={() => openMenu(habit, day)}
                    className="h-11 w-9 items-center justify-center gap-1.5"
                  >
                    <Ring
                      fraction={each.fraction}
                      status={status}
                      color={palette.ring}
                      size={18}
                      segments={each.segments}
                    />
                    <Text
                      className={`text-caption ${day === today ? "font-semibold text-now" : "text-ink-3"}`}
                    >
                      {["S", "M", "T", "W", "T", "F", "S"][weekday(day)]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        );
      }}
    />
  );
}

// "3× per week", "Every 2 days", "Mon, Wed, Fri" or "Daily".
function scheduleLabel(habit: Habit) {
  if (habit.schedule === "quota")
    return `${habit.quota_count ?? 1}× per ${habit.quota_period ?? "week"}`;
  const every = habit.interval_days ?? 1;
  if (habit.schedule === "interval" && every > 1) return `Every ${every} days`;
  const days = scheduledWeekdays(habit);
  if (habit.schedule === "interval" || days.length === 7) return "Daily";
  return days.map((day) => WEEKDAYS[day]).join(", ");
}

// A 44pt icon button for the header.
function IconButton({
  label,
  onPress,
  children,
}: {
  label: string;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className="h-11 w-11 items-center justify-center rounded-md active:bg-hover"
    >
      {children}
    </Pressable>
  );
}
