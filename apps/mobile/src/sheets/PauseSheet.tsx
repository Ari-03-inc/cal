import { activeHabits, pausePatch, useActions } from "@cal/app-core";
import { addDays, type DayKey, type HabitPause } from "@cal/domain";
import { habitColors } from "@cal/theme";
import { router } from "expo-router";
import { Check } from "lucide-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { isSkip } from "../habits/habitMenu";
import { useApp } from "../lib/app";
import { hueFor } from "../lib/data";
import { useColors } from "../lib/theme";
import { formatMonthDay, formatWeekdayMonthDay } from "../lib/time";
import { WhenPicker } from "../tasks/WhenPicker";
import { HeaderAction, Pills, Ring, Row, SectionLabel, SheetHeader } from "../ui/controls";

/*
 * Pause Habits and Edit Pause, with the Mac's choices (PauseHabits.tsx): which habits,
 * how long, and an optional reason. Pauses under way or planned are listed below.
 */

const SCOPES = [
  { value: "all", label: "All habits" },
  { value: "choose", label: "Choose" },
] as const;

const DURATIONS = [
  { value: "1", label: "Today" },
  { value: "3", label: "3 days" },
  { value: "7", label: "1 week" },
  { value: "14", label: "2 weeks" },
  { value: "custom", label: "Custom" },
] as const;

const REASONS = ["Away", "Sick", "Resting", "Busy", "Personal"].map((value) => ({
  value,
  label: value,
}));

const tnum = { fontVariant: ["tabular-nums" as const] };

function dateRange(start: DayKey, end: DayKey, today: DayKey) {
  if (start === end) return start === today ? "Today" : formatWeekdayMonthDay(start);
  return `${formatWeekdayMonthDay(start)} – ${formatWeekdayMonthDay(end)}`;
}

export function PauseSheet({
  pause: current,
  habitUuid,
  start: initialStart,
}: {
  // The pause to edit; without one the sheet makes a new pause.
  pause?: HabitPause;
  habitUuid?: string;
  start?: DayKey;
}) {
  // Kept from when the form opened: the live row follows edits synced from other devices.
  const [pause] = useState(current);
  const { data, habitToday: today, mode } = useApp();
  const colors = useColors();
  const actions = useActions();
  const habits = activeHabits(data.habits);
  // One-day skips already have Undo Skip in the habit's menu.
  const existing = data.pauses
    .filter((row) => row.end_date >= today && !isSkip(row))
    .sort((a, b) => a.start_date.localeCompare(b.start_date));
  const scopeTitle = (row: HabitPause) =>
    row.habit_uuid
      ? (data.habits.find((habit) => habit.uuid === row.habit_uuid)?.title ?? "Unknown habit")
      : "All habits";

  const [scope, setScope] = useState<"all" | "choose">(habitUuid ? "choose" : "all");
  const [selected, setSelected] = useState(habitUuid ? [habitUuid] : []);
  const otherDay = initialStart && initialStart !== today;
  const [duration, setDuration] = useState<(typeof DURATIONS)[number]["value"]>(
    pause || otherDay ? "custom" : "1",
  );
  const [from, setFrom] = useState(pause?.start_date ?? initialStart ?? today);
  const [until, setUntil] = useState(
    pause?.end_date ?? (otherDay ? addDays(initialStart, 6) : today),
  );
  const [picking, setPicking] = useState<"from" | "until" | null>(null);
  const [reason, setReason] = useState(REASONS.find(({ value }) => value === pause?.label)?.value);
  const [note, setNote] = useState(reason ? "" : (pause?.label ?? ""));

  const custom = duration === "custom";
  const start = custom ? from : today;
  const end = custom ? until : addDays(today, Number(duration) - 1);
  // A long-running pause can keep its original start while its end or reason changes.
  const canStart = (day: DayKey) => day === pause?.start_date || day >= addDays(today, -7);
  const validDates = canStart(start) && start <= end;
  const chosen = habits.filter((habit) => selected.includes(habit.uuid)).map((habit) => habit.uuid);
  const valid = validDates && (!!pause || scope === "all" || chosen.length > 0);

  const save = () => {
    if (!valid) return;
    router.back();
    const label = reason || note.trim();
    if (pause) {
      const patch = pausePatch({ start, end, label }, pause);
      if (Object.keys(patch).length > 0) void actions.updatePause(pause.uuid, patch);
    } else {
      void actions.pauseHabits({
        habitUuids: scope === "choose" ? chosen : undefined,
        start,
        end,
        label: label || undefined,
      });
    }
  };

  const toggle = (uuid: string) =>
    setSelected(
      selected.includes(uuid) ? selected.filter((each) => each !== uuid) : [...selected, uuid],
    );

  return (
    <View className="flex-1 bg-sidebar">
      <SheetHeader
        title={pause ? "Edit Pause" : "Pause Habits"}
        left={<HeaderAction title="Cancel" onPress={() => router.back()} />}
        right={
          <HeaderAction title={pause ? "Save" : "Pause"} bold disabled={!valid} onPress={save} />
        }
      />
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 40 }}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <View className="w-full max-w-[560px] gap-6 self-center">
          <Section title="Scope">
            {pause ? (
              <Text className="px-1 text-body text-ink">{scopeTitle(pause)}</Text>
            ) : (
              <Pills options={SCOPES} value={scope} onChange={setScope} />
            )}
            {!pause && scope === "choose" && (
              <>
                {habits.length > 0 && (
                  <View className="mt-3 overflow-hidden rounded-lg bg-canvas">
                    {habits.map((habit, index) => {
                      const checked = selected.includes(habit.uuid);
                      return (
                        <Pressable
                          key={habit.uuid}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked }}
                          accessibilityLabel={habit.title}
                          onPress={() => toggle(habit.uuid)}
                          className="flex-row items-center gap-3 pl-4 active:bg-hover"
                        >
                          <Ring
                            fraction={0}
                            color={habitColors(hueFor(habit), mode).ring}
                            size={18}
                          />
                          <View
                            className={`h-11 flex-1 flex-row items-center gap-3 pr-4 ${
                              index === habits.length - 1 ? "" : "border-b border-grid"
                            }`}
                          >
                            <Text className="flex-1 text-body text-ink" numberOfLines={1}>
                              {habit.title}
                            </Text>
                            {checked && (
                              <Check
                                size={18}
                                color={colors.accent}
                                strokeWidth={2}
                                absoluteStrokeWidth
                              />
                            )}
                          </View>
                        </Pressable>
                      );
                    })}
                  </View>
                )}
                {chosen.length === 0 && (
                  <Text className="mt-2 px-1 text-small text-ink-3">
                    {habits.length === 0 ? "No habits yet" : "Choose at least one habit."}
                  </Text>
                )}
              </>
            )}
          </Section>

          <Section title={pause ? "Dates" : "Duration"}>
            {!pause && <Pills options={DURATIONS} value={duration} onChange={setDuration} />}
            {custom && (
              <View className={`overflow-hidden rounded-lg bg-canvas ${pause ? "" : "mt-3"}`}>
                <Row
                  title="From"
                  value={formatWeekdayMonthDay(from)}
                  onPress={() => setPicking(picking === "from" ? null : "from")}
                />
                {picking === "from" && (
                  <WhenPicker
                    deadline
                    required
                    date={from}
                    isDisabled={(day) => !canStart(day)}
                    onChoose={(_, day) => {
                      if (day) {
                        setFrom(day);
                        if (day > until) setUntil(day);
                      }
                      setPicking(null);
                    }}
                  />
                )}
                <Row
                  title="Until"
                  value={formatWeekdayMonthDay(until)}
                  last
                  onPress={() => setPicking(picking === "until" ? null : "until")}
                />
                {picking === "until" && (
                  <WhenPicker
                    deadline
                    required
                    date={until}
                    isDisabled={(day) => day < from}
                    onChoose={(_, day) => {
                      if (day) setUntil(day);
                      setPicking(null);
                    }}
                  />
                )}
              </View>
            )}
            <Text className="mt-2 px-1 text-small text-ink-3" style={tnum}>
              {validDates
                ? `${dateRange(start, end, today)} · back ${formatWeekdayMonthDay(addDays(end, 1))}`
                : canStart(start)
                  ? "Choose an end date on or after the start."
                  : "A pause can start up to 7 days back."}
            </Text>
          </Section>

          <Section title="Reason">
            <Pills
              options={REASONS}
              value={reason}
              onChange={(value) => {
                setNote("");
                setReason(value === reason ? undefined : value);
              }}
            />
            <TextInput
              value={note}
              onChangeText={(text) => {
                setReason(undefined);
                setNote(text);
              }}
              returnKeyType="done"
              placeholder="Or a note"
              placeholderTextColor={colors["ink-3"]}
              accessibilityLabel="Optional note"
              className="mt-3 h-11 rounded-lg bg-canvas px-4 text-body text-ink"
            />
          </Section>

          {!pause && existing.length > 0 && (
            <Section title="Existing pauses">
              <View className="overflow-hidden rounded-lg bg-canvas pl-4">
                {existing.map((row, index) => {
                  const dates =
                    row.start_date === row.end_date
                      ? formatMonthDay(row.start_date)
                      : `${formatMonthDay(row.start_date)} – ${formatMonthDay(row.end_date)}`;
                  return (
                    <View
                      key={row.uuid}
                      className={`min-h-14 flex-row items-center pr-2 ${
                        index === existing.length - 1 ? "" : "border-b border-grid"
                      }`}
                    >
                      <View className="min-w-0 flex-1 py-2">
                        <Text className="text-body text-ink" numberOfLines={1}>
                          {scopeTitle(row)}
                        </Text>
                        <Text className="text-small text-ink-3" style={tnum} numberOfLines={1}>
                          {[dates, row.label].filter(Boolean).join(" · ")}
                        </Text>
                      </View>
                      <RowAction
                        title="Edit…"
                        label={`Edit pause, ${scopeTitle(row)}`}
                        onPress={() => router.setParams({ pauseUuid: row.uuid })}
                      />
                      <RowAction
                        title="Remove"
                        label={`Remove pause, ${scopeTitle(row)}`}
                        onPress={() => void actions.removePause(row.uuid)}
                      />
                    </View>
                  );
                })}
              </View>
            </Section>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View>
      <SectionLabel>{title}</SectionLabel>
      {children}
    </View>
  );
}

function RowAction({
  title,
  label,
  onPress,
}: {
  title: string;
  label: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className="h-11 justify-center px-2 active:opacity-60"
    >
      <Text className="text-body text-accent">{title}</Text>
    </Pressable>
  );
}
