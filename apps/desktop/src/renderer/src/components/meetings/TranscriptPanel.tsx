import { timestampOf } from "@cal/ai";
import { ChevronDown, ChevronUp } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import type {
  MeetingDetail,
  TranscriptionState,
  TranscriptSegment,
} from "../../../../shared/meetings";
import { useTranscriptSearch } from "../../lib/meetingNotes";
import { useTranscription } from "../../lib/meetings";
import { fieldClass } from "../settings/controls";
import { IconButton } from "../ui";
import { Highlighted, Notice, Panel } from "./parts";
import { useRetry } from "./retry";

// The third panel: what was said, by whom and when, with a search inside it.
export function TranscriptPanel({
  meeting,
  target,
}: {
  meeting: MeetingDetail;
  // The line to show; `asked` changes each time it is asked for.
  target: { segmentId: number; asked: number } | undefined;
}) {
  const { id, segments } = meeting;
  const { transcription } = useTranscription();
  const [query, setQuery] = useState("");
  const found = useTranscriptSearch(query, id);
  const matches = found?.matches.map(({ segment }) => segment.id) ?? [];
  const [current, setCurrent] = useState<number>();
  const list = useRef<HTMLDivElement>(null);

  const show = (segmentId: number, focus: boolean) => {
    setCurrent(segmentId);
    const row = list.current?.querySelector<HTMLElement>(`[data-segment="${segmentId}"]`);
    row?.scrollIntoView?.({ block: "center" });
    // Read out and scrolled from there, for one gone to from another panel.
    if (focus) row?.focus({ preventScroll: true });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: once each time it is asked for.
  useEffect(() => {
    if (target) show(target.segmentId, target.asked > 0);
  }, [target]);
  const first = matches[0];
  // The first match of a new search comes into view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: as above.
  useEffect(() => {
    if (first !== undefined) show(first, false);
  }, [found?.query, first]);

  const at = current === undefined ? -1 : matches.indexOf(current);
  const step = (by: 1 | -1) => {
    const next = matches[(at + by + matches.length) % matches.length];
    if (next !== undefined) show(next, false);
  };

  return (
    <Panel
      title="Transcript"
      controls={
        segments.length > 0 && (
          <>
            {found && (
              <span role="status" className="shrink-0 text-caption text-ink-3 tnum">
                {matches.length === 0
                  ? "No matches"
                  : `${at >= 0 ? `${at + 1} of ` : ""}${matches.length}`}
              </span>
            )}
            {matches.length > 1 && (
              <span className="flex shrink-0">
                <IconButton label="Previous match" className="h-6! w-6!" onClick={() => step(-1)}>
                  <ChevronUp size={14} strokeWidth={1.5} absoluteStrokeWidth />
                </IconButton>
                <IconButton label="Next match" className="h-6! w-6!" onClick={() => step(1)}>
                  <ChevronDown size={14} strokeWidth={1.5} absoluteStrokeWidth />
                </IconButton>
              </span>
            )}
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                if (matches.length > 0) step(event.shiftKey ? -1 : 1);
              }}
              placeholder="Search"
              aria-label="Search this transcript"
              className={`${fieldClass} h-6! max-w-44`}
            />
          </>
        )
      }
    >
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1 select-text">
        {segments.map((segment) => (
          <Line
            key={segment.id}
            segment={segment}
            query={found && matches.includes(segment.id) ? found.query : ""}
            current={segment.id === current}
          />
        ))}
        {segments.length === 0 && (
          <div className="px-1.5">
            <Notice>{emptyReason(meeting, transcription)}</Notice>
          </div>
        )}
      </div>
      {transcription && <Retry meeting={meeting} state={transcription} />}
    </Panel>
  );
}

const Line = memo(function Line({
  segment: { id, speaker, startMs, text },
  query,
  current,
}: {
  segment: TranscriptSegment;
  query: string;
  current: boolean;
}) {
  return (
    <div
      data-segment={id}
      data-current={current || undefined}
      tabIndex={-1}
      className={`flex gap-2 rounded-md px-1.5 py-1 text-body text-ink outline-none ${
        current ? "bg-active shadow-[inset_2px_0_0_var(--cal-accent)]" : ""
      }`}
    >
      <span className="w-12 shrink-0 text-right text-caption leading-5 text-ink-3 tnum">
        {timestampOf(startMs)}
      </span>
      <span
        className={`h-4 w-14 shrink-0 rounded-sm text-center text-caption leading-4 mt-0.5 ${
          speaker === "you"
            ? "bg-accent-solid text-white"
            : "text-ink-2 shadow-[inset_0_0_0_1px_var(--cal-edge)]"
        }`}
      >
        {speaker === "you" ? "You" : "Remote"}
      </span>
      <span className="min-w-0 flex-1">
        {query ? <Highlighted text={text} query={query} /> : text}
      </span>
    </div>
  );
});

function emptyReason(
  { id, status, errorMessage }: MeetingDetail,
  transcription: TranscriptionState | null,
) {
  if (status === "planned") return "Not recorded yet.";
  if (status === "recording" || status === "paused")
    return "Still recording. The transcript is made once the recording stops.";
  if (transcription?.activeJob?.meetingId === id) return "Transcribing…";
  const failed = transcription?.failed.find(({ meetingId }) => meetingId === id);
  return failed?.error ?? errorMessage ?? "There is no transcript yet.";
}

// Transcribing it again, for as long as its audio is kept.
function Retry({ meeting, state }: { meeting: MeetingDetail; state: TranscriptionState }) {
  const { id, title, status, segments, audioDeletedAt } = meeting;
  const failed = state.failed.find(({ meetingId }) => meetingId === id);
  const { question, buttons } = useRetry(
    failed ?? { meetingId: id, title, originalKnown: false },
    state,
  );
  // One that is neither done nor failed is still waiting for its first transcript.
  const again = status === "recorded" && segments.length > 0 && audioDeletedAt === undefined;
  if (state.activeJob?.meetingId === id)
    return segments.length > 0 ? (
      <p role="status" className="shrink-0 border-t border-grid px-3 py-2 text-small text-ink-2">
        Transcribing again…
      </p>
    ) : null;
  if (!failed && !again) return null;
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-2 border-t border-grid px-3 py-2"
      data-retry
    >
      <p className="min-w-0 flex-1 text-small text-ink-2">
        {question ??
          (failed && segments.length > 0 ? failed.error : "The recording is still on this Mac.")}
      </p>
      {buttons}
    </div>
  );
}
