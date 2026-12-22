import { type FormEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type {
  CustomModelInput,
  FailedTranscription,
  TranscriptionModelStatus,
  TranscriptionState,
} from "../../../../shared/meetings";
import type { Account } from "../../lib/account";
import {
  CUSTOM_RUNNER_NOTE,
  meetingsActions,
  meetingsErrorMessage,
  transcriptionActions,
  useMeetingsState,
  useTranscription,
} from "../../lib/meetings";
import { ui } from "../../lib/ui";
import { useRetry } from "../meetings/retry";
import { Segmented, Select, Switch } from "../ui";
import {
  ConfirmButton,
  closeOnEscape,
  Field,
  fieldClass,
  Group,
  Row,
  RowButton,
  SubmitButton,
} from "./controls";
import { NotesSettings } from "./MeetingNotesSettings";

/*
 * Settings > Meetings: which model turns recordings into transcripts, the models on this
 * Mac, how notes are made (./MeetingNotesSettings), and what happens to the audio. Models that upload audio are apart from the rest and
 * say so on every row.
 */

const LANGUAGES = [
  { value: "", label: "Automatic" },
  ...["en-US", "en-GB", "es", "fr", "de", "it", "pt-BR", "nl", "hi", "ja", "ko", "zh"].map(
    (value) => ({ value, label: languageName(value) }),
  ),
];

// The tag itself for one Intl doesn't take, which it throws on.
function languageName(tag: string) {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

const SPEEDS = { fast: "Fast", balanced: "Balanced", accurate: "Most accurate" };

function fileSize(bytes: number) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

// "Fast · 148 MB · 388 MB memory · English"
function tagsOf(model: TranscriptionModelStatus) {
  const { languages, sizeBytes, ramMb, speedTier } = model;
  const spoken = languages.includes("multilingual")
    ? "Many languages"
    : languages.map(languageName).join(", ");
  return [
    SPEEDS[speedTier],
    ...(sizeBytes ? [fileSize(sizeBytes)] : []),
    ...(ramMb ? [`${fileSize(ramMb * 1e6)} memory`] : []),
    spoken,
  ].join(" · ");
}

export function MeetingsSection({ account }: { account: Account }) {
  const { transcription, error, reload } = useTranscription();
  const recordingPrefs = useMeetingsState()?.prefs;
  return (
    <>
      {transcription && <Transcription state={transcription} />}
      {error && !transcription && (
        <div role="alert" className="mb-4 flex items-center gap-3 px-1 text-small text-danger">
          {error}
          <RowButton onClick={reload}>Try Again</RowButton>
        </div>
      )}
      <NotesSettings account={account} />
      <Group title="Recording and storage">
        {transcription && (
          <>
            <Row
              label="Delete raw audio after transcription"
              note="If a transcription fails, the audio is kept for 24 hours so you can try again"
            >
              <Switch
                checked={transcription.autoDeleteAudio}
                onChange={(autoDeleteAudio) =>
                  void transcriptionActions.setPrefs({ autoDeleteAudio })
                }
                label="Delete raw audio after transcription"
              />
            </Row>
            <Row label="Spoken language" note="What people speak in your meetings">
              <Select
                value={transcription.locale ?? ""}
                options={
                  LANGUAGES.some(({ value }) => value === (transcription.locale ?? ""))
                    ? LANGUAGES
                    : [
                        ...LANGUAGES,
                        {
                          value: transcription.locale ?? "",
                          label: languageName(transcription.locale ?? ""),
                        },
                      ]
                }
                onChange={(value) => void transcriptionActions.setPrefs({ locale: value || null })}
                label="Spoken language"
                width={170}
              />
            </Row>
          </>
        )}
        {recordingPrefs && (
          <Row
            label="Show floating recording bar"
            note="Its time and controls in Cal's window. The menu bar has them too."
          >
            <Switch
              checked={recordingPrefs.showFloatingPill}
              onChange={(value) => void meetingsActions.setPrefs({ showFloatingPill: value })}
              label="Show floating recording bar"
            />
          </Row>
        )}
      </Group>
    </>
  );
}

function Transcription({ state }: { state: TranscriptionState }) {
  const { models, activeJob, failed, cleanupFailed, deepgramConnected } = state;
  const rows = (local: boolean) =>
    models
      .filter((model) => model.local === local)
      .map((model) => (
        <ModelRow key={model.id} model={model} selected={model.id === state.selectedModelId} />
      ));
  return (
    <>
      <p className="mb-4 px-1 text-small text-ink-2">
        Choose what turns your recordings into transcripts.
      </p>
      {activeJob && (
        <p role="status" className="mb-4 px-1 text-small text-ink-2">
          Transcribing a recording: {activeJob.completed} of {activeJob.total} parts done
        </p>
      )}
      {failed.length > 0 && (
        <Group title="Not transcribed">
          {failed.map((recording) => (
            <FailedRow key={recording.meetingId} recording={recording} state={state} />
          ))}
        </Group>
      )}
      {cleanupFailed.length > 0 && (
        <Group title="Audio not deleted">
          {cleanupFailed.map(({ meetingId, title, error }) => (
            <Row key={meetingId} label={title} note={error}>
              <RowButton
                label={`Try deleting the audio of ${title} again`}
                onClick={() => void transcriptionActions.retryCleanup(meetingId)}
              >
                Try Again
              </RowButton>
            </Row>
          ))}
        </Group>
      )}
      <Group title="On this Mac">
        {rows(true)}
        <AddCustomModel engines={state.engines} />
      </Group>
      <Group title="Cloud (your own API key, uploads audio)">
        {rows(false)}
        <Row label="OpenAI API key" note="Uses the key from Settings > AI, never your ChatGPT plan">
          <RowButton onClick={() => ui.set({ settingsSection: "ai" })}>Open AI settings</RowButton>
        </Row>
        <DeepgramKey connected={deepgramConnected} />
      </Group>
    </>
  );
}

function FailedRow({
  recording,
  state,
}: {
  recording: FailedTranscription;
  state: TranscriptionState;
}) {
  const { question, buttons } = useRetry(recording, state);
  return (
    <Row label={recording.title} note={question ?? recording.error}>
      {buttons}
    </Row>
  );
}

function ModelRow({ model, selected }: { model: TranscriptionModelStatus; selected: boolean }) {
  const { id, displayName, description, installed, downloading, paused, progress, available } =
    model;
  const base = useId();
  const reason = available ? undefined : model.availabilityReason;
  const described = [
    ...(model.local ? [] : ["uploads"]),
    ...(model.customRunner ? ["runner"] : []),
    "tags",
    ...(description ? ["description"] : []),
    ...(reason ? ["reason"] : []),
  ].map((part) => `${base}-${part}`);

  // A download that ends, or is called off, takes away the button that was pressed. Focus
  // that was on it goes to the one there now, instead of back to the top of the page.
  const controls = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const stage = downloading ? "downloading" : paused ? "paused" : installed ? "here" : "absent";
  // biome-ignore lint/correctness/useExhaustiveDependencies: whenever the buttons change.
  useLayoutEffect(() => {
    if (focused.current && document.activeElement === document.body)
      controls.current?.querySelector("button")?.focus();
  }, [stage]);
  const percent =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.bytesReceived / progress.totalBytes) * 100))
      : 0;
  return (
    <div
      data-model={id}
      className="flex min-h-11 items-center gap-4 px-3 py-2 [&+&]:border-t [&+&]:border-grid"
    >
      <label className="flex min-w-0 flex-1 items-start gap-2.5">
        <input
          type="radio"
          name="transcription-model"
          aria-label={displayName}
          aria-describedby={described.join(" ")}
          checked={selected}
          disabled={!available}
          onChange={() => void transcriptionActions.select(id)}
          className="mt-[3px] shrink-0 accent-accent-solid"
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 text-body text-ink">
            {displayName}
            {!model.local && (
              <span
                id={`${base}-uploads`}
                data-uploads
                className="rounded-sm px-1.5 text-caption text-ink-2 shadow-[inset_0_0_0_1px_var(--cal-warning)]"
              >
                Uploads audio to provider
              </span>
            )}
            {model.customRunner && (
              <span
                data-custom-runner
                className="rounded-sm px-1.5 text-caption text-ink-2 shadow-[inset_0_0_0_1px_var(--cal-warning)]"
              >
                Custom runner
              </span>
            )}
          </span>
          <span id={`${base}-tags`} className="block text-small text-ink-3">
            {tagsOf(model)}
          </span>
          {model.customRunner && (
            <span id={`${base}-runner`} className="block text-small text-ink-2">
              {CUSTOM_RUNNER_NOTE}
            </span>
          )}
          {description && (
            <span id={`${base}-description`} className="block text-small text-ink-3">
              {description}
            </span>
          )}
          {reason && (
            <span id={`${base}-reason`} className="block text-small text-ink-2" data-reason>
              {reason}
            </span>
          )}
          {(downloading || paused) && (
            <span
              role="progressbar"
              aria-label={`${paused ? "Paused download of" : "Downloading"} ${displayName}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="mt-1.5 block h-1 overflow-hidden rounded-full bg-active"
            >
              <span className="block h-full bg-accent-solid" style={{ width: `${percent}%` }} />
            </span>
          )}
        </span>
      </label>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: only follows where the focus is. */}
      <div
        ref={controls}
        onFocus={() => {
          focused.current = true;
        }}
        // Not sent for a button that is taken away, which is how the two are told apart.
        onBlur={() => {
          focused.current = false;
        }}
        className="flex shrink-0 items-center gap-2"
      >
        {downloading || paused ? (
          <>
            <span className="text-small text-ink-3 tabular-nums">
              {paused && "Paused, "}
              {percent}%
            </span>
            {paused ? (
              <RowButton
                key="resume"
                label={`Resume ${displayName}`}
                onClick={() => void transcriptionActions.download(id)}
              >
                Resume
              </RowButton>
            ) : (
              <RowButton
                key="pause"
                label={`Pause ${displayName}`}
                onClick={() => void transcriptionActions.pauseDownload(id)}
              >
                Pause
              </RowButton>
            )}
            <RowButton
              label={`Cancel ${displayName}`}
              onClick={() => void transcriptionActions.cancelDownload(id)}
            >
              Cancel
            </RowButton>
          </>
        ) : model.custom ? (
          <ConfirmButton
            label="Remove"
            of={displayName}
            onConfirm={() => void transcriptionActions.removeCustom(id)}
          />
        ) : !model.downloadable ? null : installed ? (
          <ConfirmButton
            label="Delete"
            of={displayName}
            onConfirm={() => void transcriptionActions.deleteModel(id)}
          />
        ) : (
          <RowButton
            label={`Download ${displayName}`}
            onClick={() => void transcriptionActions.download(id)}
          >
            Download
          </RowButton>
        )}
      </div>
    </div>
  );
}

// "Add Custom Local Model…", which opens the form in its place.
function AddCustomModel({ engines }: { engines: TranscriptionState["engines"] }) {
  // Undefined until first opened. Closing gives the button the focus, so keys still reach Settings.
  const [open, setOpen] = useState<boolean>();
  if (open) return <CustomModelForm engines={engines} onClose={() => setOpen(false)} />;
  return (
    <div className="border-t border-grid px-3 py-2">
      <RowButton onClick={() => setOpen(true)} autoFocus={open === false}>
        Add Custom Local Model…
      </RowButton>
    </div>
  );
}

function CustomModelForm({
  engines,
  onClose,
}: {
  engines: TranscriptionState["engines"];
  onClose: () => void;
}) {
  // The engines that take one, which say what they need.
  const takers = engines.flatMap(({ id, displayName, customSpec }) =>
    customSpec ? [{ value: id, label: displayName, customSpec }] : [],
  );
  const [displayName, setDisplayName] = useState("");
  const [engineId, setEngineId] = useState(takers[0]?.value ?? "");
  const [runnerPath, setRunnerPath] = useState("");
  const [weightsPath, setWeightsPath] = useState("");
  const [languages, setLanguages] = useState("en");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  // The program the user has said they understand Cal can't vouch for. Another needs its own.
  const [trusted, setTrusted] = useState("");
  const spec = takers.find(({ value }) => value === engineId)?.customSpec;
  const runner = runnerPath.trim();
  const ready =
    !saving &&
    spec !== undefined &&
    displayName.trim() !== "" &&
    (!spec.weightsRequired || weightsPath.trim() !== "") &&
    (runner === "" ? !spec.runnerRequired : trusted === runner);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setSaving(true);
    setError(undefined);
    const input: CustomModelInput = {
      displayName: displayName.trim(),
      engineId,
      ...(weightsPath.trim() && { weightsPath: weightsPath.trim() }),
      ...(runner && { runnerPath: runner }),
      languages: languages.split(/[\s,]+/).filter(Boolean),
      speedTier: "balanced",
    };
    try {
      await window.cal.meetings.registerCustomModel(input);
      onClose();
    } catch (failure) {
      setError(meetingsErrorMessage(failure));
      setSaving(false);
    }
  };
  const path = { autoComplete: "off", spellCheck: false, className: fieldClass };
  return (
    <form
      onSubmit={(event) => void add(event)}
      onKeyDown={closeOnEscape(onClose)}
      aria-label="Add custom local model"
      className="flex flex-col gap-2 border-t border-grid p-3"
    >
      <Field label="Name">
        <input
          // biome-ignore lint/a11y/noAutofocus: the form opens on a click, to be filled in.
          autoFocus
          {...path}
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
          placeholder="Moonshine Base"
        />
      </Field>
      <div className="flex">
        <Segmented value={engineId} options={takers} onChange={setEngineId} label="Engine" />
      </div>
      <Field
        label={spec?.runnerRequired ? "Engine program path" : "Engine program path (optional)"}
      >
        <input
          {...path}
          value={runnerPath}
          onChange={(event) => setRunnerPath(event.target.value)}
          placeholder="/opt/homebrew/bin/my-stt"
        />
      </Field>
      {runner && (
        <label className="flex items-start gap-2 text-small text-ink-2">
          <input
            type="checkbox"
            checked={trusted === runner}
            onChange={(event) => setTrusted(event.target.checked ? runner : "")}
            className="mt-[3px] shrink-0 accent-accent-solid"
          />
          <span>{CUSTOM_RUNNER_NOTE} I trust this program with my recordings.</span>
        </label>
      )}
      <Field label={spec?.weightsRequired ? "Model weights path" : "Model weights path (optional)"}>
        <input
          {...path}
          value={weightsPath}
          onChange={(event) => setWeightsPath(event.target.value)}
          placeholder="/Users/you/Models/model.bin"
        />
      </Field>
      <Field label="Languages">
        <input
          {...path}
          value={languages}
          onChange={(event) => setLanguages(event.target.value)}
          placeholder="en, fr, or multilingual"
        />
      </Field>
      {error && (
        <p role="alert" className="text-small text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <span className="flex-1 text-small text-ink-3">{spec?.hint}</span>
        <RowButton onClick={onClose}>Cancel</RowButton>
        <SubmitButton disabled={!ready}>{saving ? "Adding…" : "Add model"}</SubmitButton>
      </div>
    </form>
  );
}

// The key lives only in this field, and leaves it as soon as it is sent.
function DeepgramKey({ connected }: { connected: boolean }) {
  // As in AddCustomModel.
  const [open, setOpen] = useState<boolean>();
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const close = () => {
    setOpen(false);
    setApiKey("");
    setError(undefined);
  };
  const connect = async (event: FormEvent) => {
    event.preventDefault();
    const key = apiKey.trim();
    if (!key || saving) return;
    setApiKey("");
    setSaving(true);
    setError(undefined);
    try {
      await window.cal.meetings.setDeepgramKey(key);
      close();
    } catch (failure) {
      setError(meetingsErrorMessage(failure));
    } finally {
      setSaving(false);
    }
  };
  if (!open)
    return (
      <Row
        label="Deepgram API key"
        note={
          connected ? "Connected. Kept encrypted on this Mac." : "Use your own Deepgram account"
        }
      >
        {connected ? (
          <ConfirmButton
            label="Disconnect"
            onConfirm={() => void transcriptionActions.disconnectDeepgram()}
          />
        ) : (
          <RowButton onClick={() => setOpen(true)} autoFocus={open === false}>
            Connect…
          </RowButton>
        )}
      </Row>
    );
  return (
    <form
      onSubmit={(event) => void connect(event)}
      onKeyDown={closeOnEscape(close)}
      aria-label="Connect Deepgram"
      className="flex flex-col gap-2 border-t border-grid p-3"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: the form opens on a click, to be filled in.
        autoFocus
        type="password"
        autoComplete="off"
        spellCheck={false}
        disabled={saving}
        value={apiKey}
        onChange={(event) => setApiKey(event.target.value)}
        placeholder="Deepgram API key"
        aria-label="Deepgram API key"
        className={fieldClass}
      />
      {error && (
        <p role="alert" className="text-small text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <span className="flex-1 text-small text-ink-3">
          Cal keeps the key encrypted on this Mac.
        </span>
        <RowButton onClick={close}>Cancel</RowButton>
        <SubmitButton disabled={!apiKey.trim() || saving}>Connect</SubmitButton>
      </div>
    </form>
  );
}
