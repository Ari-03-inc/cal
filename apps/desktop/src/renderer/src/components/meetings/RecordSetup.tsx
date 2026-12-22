import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AudioApp,
  type AudioInput,
  type AudioPermissions,
  isActive,
  type MeetingPrefs,
  type StartRecordingInput,
} from "../../../../shared/meetings";
import {
  CUSTOM_RUNNER_NOTE,
  meetingsErrorMessage,
  openMeeting,
  useMeetingsState,
  useTranscription,
} from "../../lib/meetings";
import { closeOverlay, openSettings, useUi } from "../../lib/ui";
import { Overlay, trapTab } from "../ui";

/*
 * Sets up a recording (Join & Transcribe, Start Recording…): its title, whose audio to
 * record beside the microphone, and which microphone. Opened from a call, it joins the
 * call too, and whatever goes wrong with recording never stands in the way of that.
 */

// The call services with a Mac app, by its bundle id; the others run in a browser.
const SERVICE_APPS: Record<string, string> = {
  Zoom: "us.zoom.xos",
  "Microsoft Teams": "com.microsoft.teams2",
  Webex: "com.cisco.webexmeetingsapp",
  FaceTime: "com.apple.FaceTime",
  Slack: "com.tinyspeck.slackmacgap",
};

const ALL = "all";
const appKey = (app: AudioApp) => `app:${app.pid}`;

// `app` as it runs now: itself, or the same app opened again since.
const runningApp = (apps: readonly AudioApp[], app: AudioApp) =>
  apps.find((each) => each.pid === app.pid && each.bundleId === app.bundleId) ??
  apps.find((each) => app.bundleId !== "" && each.bundleId === app.bundleId);

// The audio source to start from: the call's own app, else the last one used, else the app
// playing something now, else everything.
export function initialSource(
  apps: readonly AudioApp[],
  prefs: MeetingPrefs | undefined,
  service: string | undefined,
) {
  const own = service && SERVICE_APPS[service];
  const app =
    apps.find((each) => each.bundleId === own) ??
    (prefs?.lastTargetKind === "all_mac_audio"
      ? undefined
      : (apps.find((each) => each.bundleId === prefs?.lastBundleId) ??
        apps.find((each) => each.audioActive)));
  return app ? appKey(app) : ALL;
}

interface Devices {
  permissions?: AudioPermissions;
  apps: readonly AudioApp[];
  inputs: readonly AudioInput[];
  // Set when the recorder itself can't be reached.
  error?: string;
}

// What there is to record with, read again whenever the window comes back to the front:
// the user may have opened Zoom, or changed a permission in System Settings.
function useDevices() {
  const [devices, setDevices] = useState<Devices | null>(null);
  const load = useCallback(async () => {
    const { meetings } = window.cal;
    try {
      const [permissions, apps, inputs] = await Promise.all([
        meetings.permissions(),
        meetings.listApps(),
        meetings.listInputs(),
      ]);
      setDevices({ permissions, apps, inputs });
    } catch (error) {
      setDevices({ apps: [], inputs: [], error: meetingsErrorMessage(error) });
    }
  }, []);
  useEffect(() => {
    void load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);
  const setPermissions = (permissions: AudioPermissions) =>
    setDevices((current) => ({ apps: [], inputs: [], ...current, permissions }));
  return { devices, setPermissions };
}

const fieldClass =
  "h-7 w-full rounded-md bg-canvas px-2 text-body text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] outline-none placeholder:text-ink-3 focus:shadow-[inset_0_0_0_1px_var(--cal-accent)]";
const quietButton =
  "h-7 shrink-0 rounded-md px-3 text-small font-medium text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] hover:bg-hover";

export function RecordSetup() {
  const { title: given, call, event } = useUi((state) => state.recordSetup);
  const state = useMeetingsState();
  const prefs = state?.prefs;
  const { devices, setPermissions } = useDevices();
  const { transcription, error: transcriptionError, reload } = useTranscription();
  const engine = transcription?.models.find(({ id }) => id === transcription.selectedModelId);
  const [title, setTitle] = useState(given || "Untitled Meeting");
  const [chosenSource, setSource] = useState<AudioApp | typeof ALL>();
  const [chosenMic, setMic] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [joined, setJoined] = useState(false);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const { permissions, apps = [], inputs = [] } = devices ?? {};
  const access = permissions?.microphone;
  // Before macOS 14.2 only the microphone can be recorded.
  const systemAudio = permissions?.systemAudioSupported !== false;
  const chosenApp = chosenSource === ALL ? undefined : chosenSource;
  const source = chosenSource === ALL ? ALL : initialSource(apps, prefs, call?.service);
  const app = chosenApp
    ? runningApp(apps, chosenApp)
    : apps.find((each) => appKey(each) === source);
  // An app the user chose that has quit stays chosen: anything in its place would record
  // what they didn't ask for.
  const gone = systemAudio && !app ? chosenApp : undefined;
  // A microphone that is gone falls back to the Mac's default.
  const wantedMic = chosenMic ?? prefs?.lastMicUid ?? "";
  const mic = inputs.some((input) => input.uid === wantedMic) ? wantedMic : "";
  const defaultMic = inputs.find((input) => input.isDefault)?.name;

  const elsewhere = state && isActive(state.recording) && !busy ? state.recording : undefined;
  // Not before the sheet can say what becomes of the audio.
  const canRecord =
    !busy &&
    !elsewhere &&
    !gone &&
    engine !== undefined &&
    (access === "authorized" || access === "notDetermined");

  const join = () => {
    if (!call || joined) return;
    setJoined(true);
    openMeeting(call.url);
  };
  const joinOnly = () => {
    join();
    closeOverlay();
  };

  // Whether Cal may use the microphone, once macOS has been asked.
  const grant = async () => {
    setError(undefined);
    try {
      const next = await window.cal.meetings.requestMicAccess();
      if (open.current) setPermissions(next);
      return next.microphone === "authorized";
    } catch (failure) {
      if (open.current) setError(meetingsErrorMessage(failure));
      return false;
    }
  };

  const record = async () => {
    if (!canRecord) return;
    // What the user has been shown, whatever is chosen while macOS asks its question.
    const expectedModelId = engine.id;
    setBusy(true);
    try {
      // Before the call opens over macOS's question. The sheet may be gone by the answer.
      if (access !== "authorized" && !(await grant())) return;
      if (!open.current) return;
      // Doesn't wait for the recorder: the call opens whether or not recording works.
      join();
      setError(undefined);
      const target: StartRecordingInput["target"] = !systemAudio
        ? undefined
        : app
          ? { kind: "app", pid: app.pid, bundleId: app.bundleId || undefined, name: app.name }
          : { kind: "all_mac_audio" };
      await window.cal.meetings.start({
        title: title.trim(),
        target,
        micUid: mic || undefined,
        event,
        expectedModelId,
      });
      if (open.current) closeOverlay();
    } catch (failure) {
      if (open.current) setError(meetingsErrorMessage(failure));
    } finally {
      if (open.current) setBusy(false);
    }
  };

  const problem = error ?? devices?.error;
  return (
    <Overlay
      onClose={closeOverlay}
      width={440}
      label="Record meeting"
      onKeyDown={(event) => {
        // Keys stay in the form: typing never runs the window's shortcuts.
        event.stopPropagation();
        const { key, target } = event;
        // Enter on a button or the microphone menu is that control's own.
        const own = target instanceof HTMLButtonElement || target instanceof HTMLSelectElement;
        if (key === "Enter" && !event.nativeEvent.isComposing && !own) void record();
        else if (key === "Escape") closeOverlay();
        else return trapTab(event);
        event.preventDefault();
      }}
    >
      <div data-record-setup>
        <div className="flex max-h-[calc(76vh-44px)] flex-col gap-3 overflow-y-auto p-4">
          <h2 className="text-title-3 font-semibold text-ink">
            {call ? "Join & Transcribe" : "Start Recording"}
          </h2>
          <label className="flex flex-col gap-1">
            <span className="text-small text-ink-2">Title</span>
            <input
              // biome-ignore lint/a11y/noAutofocus: the form opens to be typed into.
              autoFocus
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              onFocus={(event) => event.target.select()}
              maxLength={500}
              placeholder="Untitled Meeting"
              className={fieldClass}
            />
          </label>

          <fieldset className="flex min-w-0 flex-col gap-1">
            <legend className="mb-1 text-small text-ink-2">Record audio from</legend>
            {systemAudio ? (
              <div className="max-h-[148px] overflow-y-auto rounded-md p-1 shadow-[inset_0_0_0_1px_var(--cal-edge)]">
                {apps.map((each) => (
                  <Source
                    key={each.pid}
                    checked={each === app}
                    onChoose={() => setSource(each)}
                    label={each.name}
                    note={each.audioActive ? "Playing audio" : undefined}
                  />
                ))}
                {gone && <Source checked disabled label={gone.name} note="Not running" />}
                <Source
                  checked={!app && !gone}
                  onChoose={() => setSource(ALL)}
                  label="All Mac audio"
                  note="Everything this Mac plays"
                />
              </div>
            ) : (
              <p className="text-small text-ink-2">
                Your microphone only. Recording other people's audio needs macOS 14.2 or later.
              </p>
            )}
            {gone && !devices?.error && (
              <p role="status" className="text-small text-ink-2" data-source-gone>
                {call && !joined
                  ? "Selected app is no longer running. Choose another source or Join without recording."
                  : "Selected app is no longer running. Choose another source."}
              </p>
            )}
            {systemAudio && app?.isBrowser && (
              <p className="text-small text-ink-2" data-browser-note>
                Browsers play all tabs through one audio process, so audio from other tabs may be
                captured.
              </p>
            )}
          </fieldset>

          <label className="flex flex-col gap-1">
            <span className="text-small text-ink-2">Microphone</span>
            {/* A native menu: a drawn one would be cut off by the sheet's edge. */}
            <span className="relative">
              <select
                value={mic}
                onChange={(event) => setMic(event.target.value)}
                className={`${fieldClass} appearance-none pr-7`}
              >
                <option value="">
                  {defaultMic ? `Mac default (${defaultMic})` : "Mac default"}
                </option>
                {inputs.map((input) => (
                  <option key={input.uid} value={input.uid}>
                    {input.name}
                  </option>
                ))}
              </select>
              <ChevronDown
                size={14}
                strokeWidth={1.5}
                absoluteStrokeWidth
                className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-ink-3"
              />
            </span>
          </label>

          {access !== undefined && access !== "authorized" && (
            <div className="flex items-center gap-3" data-mic-access={access}>
              <p className="min-w-0 flex-1 text-small text-ink-2">
                {access === "notDetermined"
                  ? "Cal needs your microphone to record you."
                  : access === "denied"
                    ? "Microphone access is off for Cal. You can turn it on in System Settings."
                    : "This Mac's settings don't allow microphone access."}
              </p>
              {access !== "restricted" && (
                <button type="button" onClick={() => void grant()} className={quietButton}>
                  Grant Microphone Access
                </button>
              )}
            </div>
          )}

          {!prefs?.consentSeen && (
            <p className="rounded-md bg-hover px-3 py-2 text-small text-ink-2" data-consent>
              Let participants know you're recording.
              {engine?.local &&
                !engine.customRunner &&
                " Audio stays on your Mac and is never uploaded."}
              {engine && !engine.local && " Their audio is uploaded to be transcribed."}
            </p>
          )}
          {transcription && (
            <div className="flex items-center gap-3" data-transcription>
              <div className="min-w-0 flex-1 text-small text-ink-2">
                <p>
                  Transcription:{" "}
                  {engine
                    ? `${engine.displayName} (${
                        !engine.local
                          ? "Uploads audio"
                          : engine.customRunner
                            ? "Custom runner"
                            : "On-device"
                      })`
                    : "no model chosen. Choose one to record."}
                </p>
                {engine?.customRunner && <p>{CUSTOM_RUNNER_NOTE}</p>}
                {engine && !engine.available && (
                  <p className="text-ink-3">
                    {engine.installed
                      ? `Not ready. ${engine.availabilityReason ?? ""}`
                      : "Not ready. Download it in Settings > Meetings."}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => openSettings("meetings")}
                className={quietButton}
              >
                Change…
              </button>
            </div>
          )}
          {!transcription &&
            (transcriptionError ? (
              <div className="flex items-center gap-3" data-transcription-error>
                <p role="alert" className="min-w-0 flex-1 text-small text-danger">
                  {transcriptionError} Recording can't start until Cal can show what happens to the
                  audio.
                </p>
                <button type="button" onClick={reload} className={quietButton}>
                  Try Again
                </button>
              </div>
            ) : (
              <p role="status" className="text-small text-ink-2">
                Checking how this will be transcribed…
              </p>
            ))}
          {elsewhere && (
            <p role="status" className="text-small text-ink-2">
              Already recording {elsewhere.title}. Stop it to start another.
            </p>
          )}
          {problem && (
            <p role="alert" className="text-small text-danger">
              {problem}
            </p>
          )}
        </div>
        <div className="flex h-11 items-center gap-2 border-t border-grid px-4">
          <button type="button" onClick={closeOverlay} className={quietButton}>
            Cancel
          </button>
          <span className="flex-1" />
          {call && !joined && (
            <button type="button" onClick={joinOnly} className={quietButton}>
              Join without recording
            </button>
          )}
          <button
            type="button"
            disabled={!canRecord}
            onClick={() => void record()}
            className="h-7 shrink-0 rounded-md bg-accent-solid px-3 text-small font-medium text-white disabled:bg-active disabled:text-ink-3"
          >
            {busy ? "Starting…" : call && !joined ? "Join & Record" : "Start Recording"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

function Source({
  checked,
  disabled = false,
  onChoose,
  label,
  note,
}: {
  checked: boolean;
  disabled?: boolean;
  onChoose?: () => void;
  label: string;
  note?: string;
}) {
  return (
    <label className="flex h-7 items-center gap-2 rounded-sm px-2 hover:bg-hover">
      <input
        type="radio"
        name="audio-source"
        checked={checked}
        disabled={disabled}
        onChange={() => onChoose?.()}
        // Choosing the one already selected changes nothing, but it is a choice.
        onClick={() => onChoose?.()}
        className="m-0 accent-accent-solid"
      />
      <span className={`min-w-0 flex-1 truncate text-body ${disabled ? "text-ink-3" : "text-ink"}`}>
        {label}
      </span>
      {note && <span className="shrink-0 text-caption text-ink-3">{note}</span>}
    </label>
  );
}
