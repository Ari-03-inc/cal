import {
  emptyHabit,
  type HabitDraft,
  type HabitSchedule,
  habitDraft,
  habitPatch,
  habitRow,
  useActions,
} from "@cal/app-core";
import type { Habit } from "@cal/domain";
import { router } from "expo-router";
import { type ReactNode, useState } from "react";
import { ScrollView, Text, TextInput, type TextInputProps, View } from "react-native";
import { useApp } from "../lib/app";
import { useColors } from "../lib/theme";
import { HeaderAction, Pill, Pills, SectionLabel, SheetHeader } from "../ui/controls";

/*
 * New Habit and Edit Habit: the Mac form's choices (what a day logs and how often), plus
 * whether the calendar shows the habit in its day strip.
 */

const TRACKS = [
  { value: "check", label: "Done or not" },
  { value: "times", label: "Times a day" },
  { value: "amount", label: "An amount" },
] as const;

const SCHEDULES: readonly { value: HabitSchedule; label: string }[] = [
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "On days" },
  { value: "quota", label: "Times per" },
  { value: "interval", label: "Every N days" },
];

const PERIODS = [
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
] as const;

const DISPLAYS = [
  { value: "strip", label: "Day strip" },
  { value: "list", label: "Habits list only" },
] as const;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function HabitSheet({ habit }: { habit?: Habit }) {
  const { data } = useApp();
  const colors = useColors();
  const actions = useActions();
  // Kept from when the form opened: `habit` itself follows edits synced from other devices.
  const [initial] = useState<HabitDraft>(habit ? habitDraft(habit) : emptyHabit);
  const [draft, setDraft] = useState(initial);
  const row = habitRow(draft);
  const set = (patch: Partial<HabitDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const week = Array.from({ length: 7 }, (_, index) => (data.weekStart + index) % 7);

  const save = () => {
    if (!row) return;
    router.back();
    if (!habit) return void actions.createHabit(row);
    const patch = habitPatch(draft, initial);
    if (Object.keys(patch).length > 0) void actions.updateHabit(habit.uuid, patch, "Edit Habit");
  };

  return (
    <View className="flex-1 bg-sidebar">
      <SheetHeader
        title={habit ? "Edit Habit" : "New Habit"}
        left={<HeaderAction title="Cancel" onPress={() => router.back()} />}
        right={
          <HeaderAction title={habit ? "Save" : "Create"} bold disabled={!row} onPress={save} />
        }
      />
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 40 }}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <View className="w-full max-w-[560px] gap-6 self-center">
          <TextInput
            autoFocus={!habit}
            value={draft.title}
            onChangeText={(title) => set({ title })}
            onSubmitEditing={save}
            returnKeyType="done"
            placeholder="Read, Gym, Meditate…"
            placeholderTextColor={colors["ink-3"]}
            accessibilityLabel="Title"
            className="h-12 rounded-lg bg-canvas px-4 text-body text-ink"
          />

          <Section title="Track">
            <Pills options={TRACKS} value={draft.track} onChange={(track) => set({ track })} />
            {draft.track === "times" && (
              <Line>
                <Field
                  label="Times a day"
                  value={draft.times}
                  onChange={(times) => set({ times })}
                />
                <Text className="text-body text-ink-2">times a day, one per tap</Text>
              </Line>
            )}
            {draft.track === "amount" && (
              <Line>
                <Field
                  label="Target"
                  value={draft.target}
                  // Some regions' keypads type a decimal comma.
                  onChange={(target) => set({ target: target.replace(",", ".") })}
                  keyboardType="decimal-pad"
                />
                <TextInput
                  value={draft.unit}
                  onChangeText={(unit) => set({ unit })}
                  placeholder="min, pages…"
                  placeholderTextColor={colors["ink-3"]}
                  accessibilityLabel="Unit"
                  autoCapitalize="none"
                  className="h-11 flex-1 rounded-md bg-hover px-3 text-body text-ink"
                />
              </Line>
            )}
          </Section>

          <Section title="Repeat">
            <Pills
              options={SCHEDULES}
              value={draft.schedule}
              onChange={(schedule) => set({ schedule })}
            />
            {draft.schedule === "weekdays" && (
              <View className="flex-row gap-1">
                {week.map((day) => {
                  const on = draft.weekdays.includes(day);
                  return (
                    <Pill
                      key={day}
                      grow
                      label={WEEKDAYS[day]?.slice(0, 2) ?? ""}
                      accessibilityLabel={WEEKDAYS[day]}
                      on={on}
                      onPress={() =>
                        set({
                          weekdays: on
                            ? draft.weekdays.filter((each) => each !== day)
                            : [...draft.weekdays, day],
                        })
                      }
                    />
                  );
                })}
              </View>
            )}
            {draft.schedule === "quota" && (
              <Line>
                <Field label="Times" value={draft.count} onChange={(count) => set({ count })} />
                <Text className="text-body text-ink-2">times per</Text>
                <Pills
                  options={PERIODS}
                  value={draft.period}
                  onChange={(period) => set({ period })}
                />
              </Line>
            )}
            {draft.schedule === "interval" && (
              <Line>
                <Text className="text-body text-ink-2">Every</Text>
                <Field label="Days" value={draft.every} onChange={(every) => set({ every })} />
                <Text className="text-body text-ink-2">days</Text>
              </Line>
            )}
          </Section>

          <Section title="Show in">
            <Pills
              options={DISPLAYS}
              // Block displays have no choice here and stay as they are.
              value={DISPLAYS.find((each) => each.value === draft.display)?.value}
              onChange={(display) => set({ display })}
            />
          </Section>
        </View>
      </ScrollView>
    </View>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View>
      <SectionLabel>{title}</SectionLabel>
      <View className="gap-3 rounded-lg bg-canvas p-4">{children}</View>
    </View>
  );
}

const Line = ({ children }: { children: ReactNode }) => (
  <View className="flex-row items-center gap-2">{children}</View>
);

// A short field for a number.
function Field({
  label,
  value,
  onChange,
  keyboardType = "number-pad",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  keyboardType?: TextInputProps["keyboardType"];
}) {
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      keyboardType={keyboardType}
      accessibilityLabel={label}
      selectTextOnFocus
      className="h-11 w-16 rounded-md bg-hover px-2 text-center text-body text-ink"
      style={{ fontVariant: ["tabular-nums"] }}
    />
  );
}
