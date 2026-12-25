import { type ModelRef, resolveModelSelection } from "@cal/ai";
import {
  type AskAiPhase,
  canApply,
  reviewProposal,
  useActions,
  useAskAi,
  useCal,
  useSettings,
} from "@cal/app-core";
import { parseQuickEntry, pieces, type TokenKind } from "@cal/nlp";
import { randomUUID } from "expo-crypto";
import { router } from "expo-router";
import {
  Bell,
  CalendarDays,
  ChevronsUpDown,
  Clock,
  Flag,
  Folder,
  Hash,
  Hourglass,
  Moon,
  Repeat,
  Sparkles,
  Zap,
} from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, useWindowDimensions, View } from "react-native";
import { ai } from "../data/ai";
import { calendar } from "../data/cal";
import { aiErrorMessage, chosenModelText, useAiState } from "../lib/ai";
import { useApp } from "../lib/app";
import { now } from "../lib/clock";
import { type ListId, newTaskIn } from "../lib/lists";
import { useColors } from "../lib/theme";
import { Button, HeaderAction, SheetHeader } from "../ui/controls";
import { ModelPickerSheet, type PickerAnchor, pickerAnchor } from "./ModelPickerSheet";

/*
 * Quick Entry: one line of natural language. Recognized parts light up as you type
 * (the input's children are styled spans) and are listed as chips underneath; Add
 * creates the to-do, and a block when a time was given.
 *
 * With AI on, Ask AI sends the line to a model instead and shows what it would change, to
 * apply or go back and edit. Add and Return never do: they read the text on this device.
 */

const TOKEN_ICONS: Partial<Record<TokenKind, typeof Flag>> = {
  when: CalendarDays,
  date_range: CalendarDays,
  time: Clock,
  time_range: Clock,
  evening: Moon,
  later: CalendarDays,
  deadline: Flag,
  estimate: Hourglass,
  duration: Hourglass,
  priority: Zap,
  list: Folder,
  tag: Hash,
  recurrence: Repeat,
  reminder: Bell,
};

export function QuickEntrySheet({
  initialText = "",
  list = "inbox",
}: {
  initialText?: string;
  // Where the new to-do goes unless the text says otherwise.
  list?: ListId;
}) {
  const { data, today } = useApp();
  const colors = useColors();
  const actions = useActions();
  const { source } = useCal();
  const { account, device } = useSettings();
  const aiState = useAiState();
  // For this request only; by default the one chosen in Settings.
  const [model, setModel] = useState<ModelRef>();
  const [picking, setPicking] = useState<{ anchor?: PickerAnchor } | null>(null);
  const asking = useAskAi(
    {
      source,
      calendar,
      actions,
      account,
      device,
      // The device's zone, as Add reads the text.
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      now,
      newId: randomUUID,
      ai,
    },
    aiErrorMessage,
  );
  const { phase } = asking;
  const reviewing = phase.kind === "proposal";
  const working = phase.kind === "working";
  // The model that will run. The saved one is named only when nothing can run.
  const modelInUse =
    model ??
    resolveModelSelection(aiState, "fast")?.model ??
    aiState.preferences.defaults.fast?.model;
  const [text, setText] = useState(initialText);
  const entry = parseQuickEntry(text, {
    now: now(),
    surface: "list",
    kind: "task",
    projects: data.projects,
  });
  const chips = entry.tokens.filter((token) => token.applied && token.kind !== "mode");

  const submit = async () => {
    if (!entry.title) return;
    router.back();
    // The list's defaults (Today, a project…), overridden by anything typed.
    await actions.createFromEntry(entry, newTaskIn(list, today));
  };
  const cancel = () => {
    asking.cancel();
    router.back();
  };
  const apply = async () => {
    // Closed meanwhile, there is no sheet left to go back from.
    if ((await asking.apply()) && open.current) router.back();
  };
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  // The text as styled runs: recognized tokens get the accent tint. A token nested in
  // another (a zone inside its time) is skipped, so no text shows twice.
  const runs = pieces(
    text,
    entry.tokens.filter((each) => each.applied),
  );

  return (
    <View className="flex-1 bg-raised">
      <SheetHeader
        title={reviewing ? "Review Changes" : "New To-Do"}
        left={
          reviewing ? (
            <HeaderAction title="Edit" onPress={asking.cancel} />
          ) : (
            <HeaderAction title="Cancel" onPress={cancel} />
          )
        }
        right={
          reviewing ? (
            <HeaderAction
              title="Apply"
              bold
              disabled={!canApply(phase)}
              onPress={() => void apply()}
            />
          ) : (
            <HeaderAction
              title="Add"
              bold
              disabled={!entry.title || working}
              onPress={() => void submit()}
            />
          )
        }
      />
      <View className="px-4">
        <TextInput
          autoFocus
          onChangeText={(next) => {
            // An answer to other words is no answer to these.
            if (next !== text && phase.kind !== "idle") asking.cancel();
            setText(next);
          }}
          onSubmitEditing={() => {
            // Changes are applied with their own button, not by a Return meant for the text.
            if (!working && !reviewing) void submit();
          }}
          returnKeyType="done"
          blurOnSubmit={false}
          autoCorrect={false}
          placeholder="Call the movers tomorrow 3pm ~30m !fri /launch"
          placeholderTextColor={colors["ink-3"]}
          className="min-h-12 py-2 text-title-3 text-ink"
          multiline
        >
          <Text className="text-title-3 text-ink">
            {runs.map((piece, index) => (
              <Text
                // biome-ignore lint/suspicious/noArrayIndexKey: runs are positional text.
                key={index}
                className={piece.token ? "bg-accent-soft text-accent" : ""}
              >
                {piece.text}
              </Text>
            ))}
          </Text>
        </TextInput>
        <View
          className={`min-h-14 flex-row flex-wrap items-center gap-2 py-3 ${reviewing ? "hidden" : ""}`}
        >
          {chips.length === 0 ? (
            <Text className="text-small text-ink-3">
              Try <Text className="text-ink-2">tomorrow</Text>,{" "}
              <Text className="text-ink-2">tonight</Text>, <Text className="text-ink-2">!fri</Text>,{" "}
              <Text className="text-ink-2">~45m</Text>, <Text className="text-ink-2">p1</Text>,{" "}
              <Text className="text-ink-2">/project</Text>
            </Text>
          ) : (
            chips.map(({ kind, label, start }) => {
              const Icon = TOKEN_ICONS[kind] ?? CalendarDays;
              return (
                <View
                  key={start}
                  className="h-8 flex-row items-center gap-1.5 rounded-full bg-hover pl-2.5 pr-3"
                >
                  <Icon size={14} color={colors["ink-2"]} strokeWidth={1.5} absoluteStrokeWidth />
                  <Text
                    className="text-small font-medium text-ink-2"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {label}
                  </Text>
                </View>
              );
            })
          )}
        </View>
        {entry.title && !reviewing ? (
          <Text className="pb-4 text-small text-ink-3" numberOfLines={1}>
            “{entry.title}”
          </Text>
        ) : null}
        {aiState.enabled && !reviewing && (
          <View className="flex-row items-center gap-2 pb-3">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !text.trim() || working }}
              disabled={!text.trim() || working}
              onPress={() =>
                void asking.ask({ text: text.trim(), model }, aiState.preferences.privacy)
              }
              className={`h-9 flex-row items-center gap-1.5 rounded-full bg-hover px-3 active:bg-active ${
                !text.trim() || working ? "opacity-50" : ""
              }`}
            >
              <Sparkles size={14} color={colors.accent} strokeWidth={1.5} absoluteStrokeWidth />
              <Text className="text-small font-medium text-ink">Ask AI</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Model for this request: ${chosenModelText(aiState, modelInUse).text}`}
              disabled={working}
              onPress={(event) => setPicking({ anchor: pickerAnchor(event) })}
              className="h-9 min-w-0 shrink flex-row items-center gap-1 rounded-full px-2 active:bg-hover"
            >
              <Text className="shrink text-small text-ink-2" numberOfLines={1}>
                {chosenModelText(aiState, modelInUse).text}
              </Text>
              <ChevronsUpDown
                size={12}
                color={colors["ink-3"]}
                strokeWidth={1.5}
                absoluteStrokeWidth
              />
            </Pressable>
          </View>
        )}
        {working && (
          <View className="flex-row items-center gap-3 pb-4">
            <Text accessibilityLiveRegion="polite" className="flex-1 text-small text-ink-2">
              Asking…
            </Text>
            <Button title="Cancel" onPress={asking.cancel} />
          </View>
        )}
        {phase.kind === "error" && (
          <View className="flex-row items-center gap-3 pb-4">
            <Text accessibilityRole="alert" className="flex-1 text-small text-danger">
              {phase.message}
            </Text>
            <Button
              title="Try Again"
              onPress={() => void asking.retry(aiState.preferences.privacy, { model })}
            />
          </View>
        )}
      </View>
      {reviewing && <Review phase={phase} names={[...data.projects, ...data.areas]} />}
      <ModelPickerSheet
        visible={picking !== null}
        anchor={picking?.anchor}
        title="Model for This Request"
        value={modelInUse}
        onChoose={({ connectionId, modelId }) => setModel({ connectionId, modelId })}
        onClose={() => setPicking(null)}
        onManage={() => router.push("/ai-settings")}
      />
    </View>
  );
}

// What the model would change, before any of it is saved.
function Review({
  phase: { proposal, summary, clarification },
  names,
}: {
  phase: Extract<AskAiPhase, { kind: "proposal" }>;
  names: readonly { uuid: string; title: string }[];
}) {
  const { changes, warnings } = reviewProposal(proposal, names);
  const { height } = useWindowDimensions();
  return (
    // The sheet is as tall as its content, which has to fit above the keyboard.
    <ScrollView
      style={{ maxHeight: height * 0.35 }}
      contentContainerClassName="gap-3 px-4 pb-8"
      keyboardShouldPersistTaps="handled"
    >
      {clarification ? (
        <View className="gap-0.5">
          <Text className="text-body text-ink">{clarification}</Text>
          <Text className="text-small text-ink-3">
            Tap Edit and answer in your text, then ask again.
          </Text>
        </View>
      ) : null}
      {summary ? <Text className="text-small text-ink-2">{summary}</Text> : null}
      {changes.length === 0 && !clarification && (
        <Text className="text-small text-ink-2">Nothing to change.</Text>
      )}
      {changes.map(({ key, text, details }) => (
        <View key={key} className="gap-0.5 rounded-lg bg-hover px-3 py-2.5">
          <Text className="text-body text-ink">{text}</Text>
          {details ? <Text className="text-small text-ink-2">{details}</Text> : null}
        </View>
      ))}
      {warnings.map((warning) => (
        <Text key={warning} className="text-small text-warning">
          {warning}
        </Text>
      ))}
    </ScrollView>
  );
}
