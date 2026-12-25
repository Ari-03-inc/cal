import { isDayKey } from "@cal/domain";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { useApp } from "../src/lib/app";
import { PauseSheet } from "../src/sheets/PauseSheet";

// /pause for every habit, /pause?habitUuid=…&start=2026-10-28 for one, or
// /pause?pauseUuid=… to edit a pause.
export default function PauseRoute() {
  const { habitUuid, pauseUuid, start } = useLocalSearchParams<{
    habitUuid?: string;
    pauseUuid?: string;
    start?: string;
  }>();
  const { data } = useApp();
  const pause = data.pauses.find((row) => row.uuid === pauseUuid);
  const missing = pauseUuid !== undefined && !pause;
  useEffect(() => {
    if (data.loaded && missing) router.back();
  }, [data.loaded, missing]);
  if (missing) return null;
  // Edit… under Existing pauses swaps the params in place, so the form starts over.
  return (
    <PauseSheet
      key={pauseUuid}
      pause={pause}
      habitUuid={habitUuid}
      start={start && isDayKey(start) ? start : undefined}
    />
  );
}
