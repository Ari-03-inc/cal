import { useTable } from "@cal/app-core";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { MeetingNoteSheet } from "../src/sheets/MeetingNoteSheet";

// /meeting-note?uuid=… shows one summary, and closes if it is removed on another device.
export default function MeetingNoteRoute() {
  const { uuid } = useLocalSearchParams<{ uuid?: string }>();
  const { rows, loaded } = useTable("meeting_notes");
  const note = rows.find((row) => row.uuid === uuid);
  useEffect(() => {
    if (loaded && !note) router.back();
  }, [loaded, note]);
  return note ? <MeetingNoteSheet note={note} /> : null;
}
