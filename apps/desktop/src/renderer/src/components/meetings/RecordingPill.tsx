import { Mic, MicOff, Pause, Play, Square, TriangleAlert, X } from "lucide-react";
import { elapsedText, type RecordingState, warningText } from "../../../../shared/meetings";
import { meetingsActions, useMeetingsState, useRecordingLevels } from "../../lib/meetings";
import { IconButton } from "../ui";

/*
 * The recording under way, at the bottom of the window: its time, both tracks' levels and
 * the controls, with anything wrong and the question at the event's end on top of them.
 */
export function RecordingPill() {
  const state = useMeetingsState();
  if (!state || state.recording.status === "idle" || !state.prefs.showFloatingPill) return null;
  // Keyed, so one recording's levels never show on the next.
  return <Pill key={state.recording.meetingId} recording={state.recording} />;
}

const ICON = { size: 14, strokeWidth: 1.5, absoluteStrokeWidth: true } as const;

function Pill({ recording }: { recording: RecordingState }) {
  const { status, title, paused, micMuted, warnings, scheduledEndPrompt } = recording;
  const failed = status === "failed";
  const running = status === "recording" || status === "paused";
  // Once it has ended, only how much was saved matters, which main knows by then.
  const alerts = failed
    ? [recording.error ?? "The recording was cut short."]
    : // Both tracks can lose audio at once, which reads the same.
      [...new Set(warnings.map(warningText))];
  return (
    <section
      aria-label="Recording"
      data-recording-pill={status}
      className="rise-in w-[400px] max-w-full overflow-hidden rounded-xl bg-raised text-ink shadow-float"
    >
      {scheduledEndPrompt && (
        <div role="alert" className="flex h-10 items-center gap-2 border-b border-grid pr-2 pl-3">
          <span className="min-w-0 flex-1 truncate text-body">Still in this meeting?</span>
          <TextButton onClick={() => void meetingsActions.stop()}>Stop</TextButton>
          <TextButton primary onClick={() => void meetingsActions.keepRecording()}>
            Keep recording
          </TextButton>
        </div>
      )}
      {alerts.length > 0 && (
        <div role="status" className="border-b border-grid px-3 py-2">
          <ul className="flex flex-col gap-1">
            {alerts.map((alert) => (
              <li key={alert} className="flex gap-2 text-small text-ink-2">
                <TriangleAlert
                  {...ICON}
                  size={12}
                  className={`mt-0.5 shrink-0 ${failed ? "text-danger" : "text-warning"}`}
                />
                {alert}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex h-10 items-center gap-2 pr-1.5 pl-3">
        <span
          aria-hidden
          className={`h-2 w-2 shrink-0 rounded-full ${
            failed
              ? "bg-ink-3"
              : paused
                ? "bg-warning"
                : `bg-danger ${status === "recording" ? "motion-safe:animate-pulse" : ""}`
          }`}
        />
        {running ? <Running recording={recording} /> : <Elapsed ms={recording.elapsedMs} />}
        <span className="min-w-0 flex-1 truncate text-small text-ink-2" title={title}>
          {status === "starting"
            ? "Starting…"
            : status === "stopping"
              ? "Saving…"
              : failed
                ? `${title}: stopped`
                : title}
        </span>
        {failed && (
          <IconButton label="Dismiss" onClick={() => void meetingsActions.dismiss()}>
            <X {...ICON} />
          </IconButton>
        )}
        {running && (
          <div className="flex shrink-0">
            <IconButton
              label={paused ? "Resume recording" : "Pause recording"}
              onClick={() => void meetingsActions.togglePaused()}
            >
              {paused ? <Play {...ICON} /> : <Pause {...ICON} />}
            </IconButton>
            <IconButton
              label={micMuted ? "Unmute my recording" : "Mute my recording"}
              title={`${micMuted ? "Unmute" : "Mute"} my recording. Muting in Zoom or Teams doesn't mute what Cal records.`}
              aria-pressed={micMuted}
              onClick={() => void meetingsActions.toggleMuted()}
              className={micMuted ? "text-danger" : ""}
            >
              {micMuted ? <MicOff {...ICON} /> : <Mic {...ICON} />}
            </IconButton>
            <IconButton label="Stop recording" onClick={() => void meetingsActions.stop()}>
              <Square {...ICON} size={12} className="fill-current" />
            </IconButton>
          </div>
        )}
      </div>
    </section>
  );
}

// The parts that change ten times a second, apart so the rest of the pill doesn't.
function Running({ recording }: { recording: RecordingState }) {
  const levels = useRecordingLevels();
  const { elapsedMs, paused, micMuted, targetAppName } = recording;
  return (
    <>
      {/* A pause comes with its exact time, which may be later than the last levels. */}
      <Elapsed ms={paused ? elapsedMs : Math.max(elapsedMs, levels?.elapsedMs ?? 0)} />
      <div className="flex w-[96px] shrink-0 flex-col gap-1">
        <Level name="You" level={paused || micMuted ? 0 : (levels?.mic ?? 0)} />
        {targetAppName !== undefined && (
          <Level name="Remote" level={paused ? 0 : (levels?.app ?? 0)} />
        )}
      </div>
    </>
  );
}

function Elapsed({ ms }: { ms: number }) {
  return (
    <span role="timer" className="shrink-0 text-body font-medium tnum">
      {elapsedText(ms)}
    </span>
  );
}

// How full the bar is. Loudness is linear and speech sits near its bottom, around 0.02 to
// 0.2, so it is drawn in decibels: from -50 dB up to full scale.
const fullness = (level: number) =>
  level <= 0 ? 0 : Math.min(1, Math.max(0, 1 + (20 * Math.log10(level)) / 50));

function Level({ name, level }: { name: string; level: number }) {
  const percent = Math.round(fullness(level) * 100);
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-10 text-caption text-ink-3">{name}</span>
      {/* biome-ignore lint/a11y/useSemanticElements: a native meter can't be drawn this thin. */}
      <div
        role="meter"
        aria-label={`${name} level`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1 flex-1 overflow-hidden rounded-full bg-active"
      >
        <div
          className="h-full origin-left rounded-full bg-success transition-transform duration-100 motion-reduce:transition-none"
          style={{ transform: `scaleX(${percent / 100})` }}
        />
      </div>
    </div>
  );
}

function TextButton({
  primary = false,
  onClick,
  children,
}: {
  primary?: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`h-6 shrink-0 rounded-md px-2 text-small font-medium ${
        primary
          ? "bg-accent-solid text-white"
          : "text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] hover:bg-hover"
      }`}
    >
      {children}
    </button>
  );
}
