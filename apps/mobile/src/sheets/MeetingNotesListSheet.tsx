import { newestMeetingNotes, useTable } from "@cal/app-core";
import { toDayKey } from "@cal/domain";
import { router } from "expo-router";
import { ChevronRight } from "lucide-react-native";
import { FlatList, Pressable, Text, View } from "react-native";
import { openMeetingNote } from "../lib/events";
import { useColors } from "../lib/theme";
import { formatFullDate } from "../lib/time";
import { HeaderAction, SheetHeader } from "../ui/controls";

// Every meeting summary sent from the Mac, newest first (Settings > Meeting Notes).
export function MeetingNotesListSheet() {
  const notes = newestMeetingNotes(useTable("meeting_notes").rows);
  const colors = useColors();
  return (
    <View className="flex-1 bg-sidebar">
      <SheetHeader
        title="Meeting Notes"
        right={<HeaderAction title="Done" bold onPress={() => router.back()} />}
      />
      <FlatList
        data={notes}
        keyExtractor={(note) => note.uuid}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 40 }}
        ListEmptyComponent={
          <Text className="px-1 text-body text-ink-3">
            No summaries yet. On your Mac, turn on "Sync approved summaries to iPhone & iPad" in
            Settings, then send one from Meeting Notes.
          </Text>
        }
        renderItem={({ item: { uuid, title, meeting_started_at, template_name }, index }) => (
          <Pressable
            accessibilityRole="button"
            onPress={() => openMeetingNote(uuid)}
            className={`w-full max-w-[560px] self-center bg-canvas pl-4 active:bg-hover ${
              index === 0 ? "rounded-t-lg" : ""
            } ${index === notes.length - 1 ? "rounded-b-lg" : ""}`}
          >
            <View
              className={`min-h-14 flex-row items-center gap-3 py-2 pr-4 ${
                index === notes.length - 1 ? "" : "border-b border-grid"
              }`}
            >
              <View className="min-w-0 flex-1">
                <Text className="text-body text-ink" numberOfLines={1}>
                  {title}
                </Text>
                <Text className="text-small text-ink-3" numberOfLines={1}>
                  {[formatFullDate(toDayKey(new Date(meeting_started_at))), template_name]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
              <ChevronRight
                size={16}
                color={colors["edge-strong"]}
                strokeWidth={1.5}
                absoluteStrokeWidth
              />
            </View>
          </Pressable>
        )}
      />
    </View>
  );
}
