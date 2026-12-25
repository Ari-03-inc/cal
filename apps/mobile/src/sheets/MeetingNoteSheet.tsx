import type { MeetingNote } from "@cal/app-core";
import { toDayKey } from "@cal/domain";
import { router } from "expo-router";
import { ScrollView, Text, View } from "react-native";
import { type NoteBlock, noteBlocks } from "../lib/noteMarkdown";
import { formatFullDate, formatTime } from "../lib/time";
import { HeaderAction, SheetHeader } from "../ui/controls";

// A meeting summary sent from the Mac, to read. It is changed and removed there.
export function MeetingNoteSheet({ note }: { note: MeetingNote }) {
  const { title, meeting_started_at, template_name, markdown } = note;
  const start = new Date(meeting_started_at);
  return (
    <View className="flex-1 bg-sidebar">
      <SheetHeader
        title="Meeting Notes"
        right={<HeaderAction title="Done" bold onPress={() => router.back()} />}
      />
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 40 }}
      >
        <View className="w-full max-w-[560px] gap-4 self-center">
          <View className="gap-1 px-1">
            <Text accessibilityRole="header" className="text-title-2 font-semibold text-ink">
              {title}
            </Text>
            <Text className="text-body text-ink-2" style={{ fontVariant: ["tabular-nums"] }}>
              {formatFullDate(toDayKey(start))}, {formatTime(start)}
            </Text>
            {template_name ? (
              <View className="mt-1 self-start rounded-md bg-active px-2 py-0.5">
                <Text className="text-small text-ink-2">{template_name}</Text>
              </View>
            ) : null}
          </View>
          <View className="gap-2 rounded-lg bg-canvas p-4">
            {noteBlocks(markdown).map((block, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed text, read in order.
              <Block key={index} block={block} />
            ))}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

function Block({ block: { kind, text } }: { block: NoteBlock }) {
  switch (kind) {
    case "heading":
      return (
        <Text accessibilityRole="header" className="mt-2 text-title-3 font-semibold text-ink">
          {text}
        </Text>
      );
    case "bullet":
      return (
        <View className="flex-row gap-2">
          <Text className="text-body text-ink-3">•</Text>
          <Text selectable className="flex-1 text-body text-ink">
            {text}
          </Text>
        </View>
      );
    case "paragraph":
      return (
        <Text selectable className="text-body text-ink">
          {text}
        </Text>
      );
    case "remark":
      return <Text className="text-small text-ink-3">{text}</Text>;
  }
}
