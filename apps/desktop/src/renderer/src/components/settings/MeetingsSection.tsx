import type { TranscriptionEngineInfo } from "@cal/ai";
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
  Disclosure,
  Field,
  fieldClass,
  Group,
  Row,
  RowButton,
  SubmitButton,
} from "./controls";
import { NotesSettings } from "./MeetingNotesSettings";

/*
 * Settings > Meetings: which model turns recordings into transcripts, how notes are made
 * (./MeetingNotesSettings), and what happens to the audio. Models are listed by family, and
 * those that upload audio apart from the rest, by the service it goes to.
 */

const LANGUAGES = [
  { value: "", label: "Automatic" },
  ...[
    "en-US",
    "en-GB",
    "es",
    "fr",
    "de",
    "it",
    "pt-BR",
    "nl",
    "pl",
    "el",
    "ar",
    "hi",
    "ja",
    "ko",
    "vi",
    "zh",
  ].map((value) => ({ value, label: languageName(value) })),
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
  // Some list a language once for each country.
  const { size } = new Set(languages.map((tag) => tag.split("-")[0]));
  const spoken = languages.includes("multilingual")
    ? "Many languages"
    : size > 3
      ? `${size} languages`
      : languages.map(languageName).join(", ");
  return [
    SPEEDS[speedTier],
    ...(sizeBytes ? [fileSize(sizeBytes)] : []),
    ...(ramMb ? [`${fileSize(ramMb * 1e6)} memory`] : []),
    spoken,
  ].join(" · ");
}

const sameLanguage = (a: string, b: string) => a.split("-")[0] === b.split("-")[0];

// What is wrong with the language set for the model in use, which is chosen far above it.
function languageProblem({ models, selectedModelId, locale }: TranscriptionState) {
  const model = models.find(({ id }) => id === selectedModelId);
  if (!model || model.available) return undefined;
  const { displayName, family, languages, needsLanguage, availabilityReason } = model;
  // Which languages it is ready for is up to the Mac.
  if (family === "apple") return `${displayName} isn't ready. ${availabilityReason ?? ""}`;
  if (locale === null)
    return needsLanguage && `${displayName} can't tell languages apart. Choose the one spoken.`;
  const known = (tag: string) => tag === "multilingual" || sameLanguage(tag, locale);
  return languages.some(known)
    ? undefined
    : `${displayName} doesn't support ${languageName(locale)}. Choose another model or language.`;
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
            {/* Always there, so that what it comes to say is read out. */}
            <p role="status" className="px-3 text-small text-ink-2 not-empty:pb-2.5">
              {languageProblem(transcription)}
            </p>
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
  const { models, engines, activeJob, failed, cleanupFailed, selectedModelId } = state;
  return (
    <>
      <p className="mb-4 px-1 text-small text-ink-2">
        Choose what turns your recordings into transcripts.
        {models.some(({ family, available }) => family === "apple" && available) &&
          " If you're not sure, start with Apple Speech."}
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
      <Group
        title="Local transcription"
        note="These run on this Mac. All but Apple Speech are downloaded first."
      >
        {models
          .filter(({ family }) => family === "apple")
          .map((model) => (
            <ModelRow key={model.id} model={model} selected={model.id === selectedModelId} />
          ))}
        {Object.entries(FAMILIES).map(([family, title]) => (
          <ModelFamily
            key={family}
            title={title}
            models={models.filter((model) => model.family === family)}
            selectedModelId={selectedModelId}
          />
        ))}
        <AddCustomModel engines={engines} />
      </Group>
      <Group
        title="Cloud transcription"
        note="These upload your recording's audio to the provider you choose. Each uses your own API key."
      >
        {engines
          .filter(({ local }) => !local)
          .map((engine) => (
            <ModelFamily
              key={engine.id}
              title={engine.displayName}
              models={models.filter(({ engineId }) => engineId === engine.id)}
              selectedModelId={selectedModelId}
              service={engine}
              connected={state.connectedEngines.includes(engine.id)}
            />
          ))}
      </Group>
    </>
  );
}

// The local families there are, in the order they are listed. Apple's one model needs none.
const FAMILIES: Partial<Record<TranscriptionModelStatus["family"], string>> = {
  cohere: "Cohere",
  whisper: "Whisper",
  parakeet: "Parakeet",
  qwen: "Qwen",
  moonshine: "Moonshine",
  nemotron: "Nemotron",
  custom: "Your own models",
};

const percentOf = ({ progress }: TranscriptionModelStatus) =>
  progress && progress.totalBytes > 0
    ? Math.min(100, Math.round((progress.bytesReceived / progress.totalBytes) * 100))
    : 0;

// What to know about a family while it is closed: the first of these that is true.
function familyStatus(
  models: readonly TranscriptionModelStatus[],
  selectedModelId: string,
  blocked: boolean,
) {
  const selected = models.find(({ id }) => id === selectedModelId);
  if (selected) return `${selected.available ? "In use" : "Not ready"}: ${selected.displayName}`;
  const moving =
    models.find(({ downloading }) => downloading) ?? models.find((each) => each.paused);
  if (moving) return `${moving.downloading ? "Downloading" : "Paused at"} ${percentOf(moving)}%`;
  if (!models.every(({ local }) => local)) return blocked ? "Not set up" : "Key added";
  if (blocked) return "Not available";
  const here = models.filter(({ installed, downloadable }) => installed && downloadable).length;
  return here > 0 ? `${here} downloaded` : undefined;
}

/**
 * A family of models, or a service's, under a heading that opens and closes. Only the one with
 * the model in use starts open. What keeps all of its models from being used is said once,
 * above them.
 */
function ModelFamily({
  title,
  models,
  selectedModelId,
  service,
  connected = false,
}: {
  title: string;
  models: readonly TranscriptionModelStatus[];
  selectedModelId: string;
  // Set for models that upload audio.
  service?: TranscriptionEngineInfo;
  connected?: boolean;
}) {
  const base = useId();
  const [first] = models;
  if (!first) return null;
  // A service's newest model is one it still runs, so what stops that one stops them all.
  const { availabilityReason } = first;
  const shared =
    service ||
    (models.length > 1 && models.every((each) => each.availabilityReason === availabilityReason))
      ? availabilityReason
      : undefined;
  const blocked = service ? shared !== undefined : models.every((each) => each.availabilityReason);
  const status = familyStatus(models, selectedModelId, blocked);
  const current = models.filter(({ legacy }) => !legacy);
  const best = first.local && !first.custom && current.length > 1 ? current[0] : undefined;
  return (
    <Disclosure
      label={title}
      defaultOpen={first.custom || models.some(({ id }) => id === selectedModelId)}
      trailing={
        <>
          <span className="text-small text-ink-3">
            {models.length} {models.length === 1 ? "model" : "models"}
          </span>
          {service && (
            <span
              id={`${base}-uploads`}
              data-uploads
              className="rounded-sm px-1.5 text-caption text-ink-2 shadow-[inset_0_0_0_1px_var(--cal-warning)]"
            >
              Uploads audio
            </span>
          )}
          {status && (
            <span
              data-status
              className="ml-auto min-w-0 truncate text-small text-ink-2 tabular-nums"
            >
              {status}
            </span>
          )}
        </>
      }
    >
      {service ? (
        <ServiceKey
          service={service}
          connected={connected}
          reason={shared}
          noteId={`${base}-why`}
        />
      ) : (
        shared && (
          <p id={`${base}-why`} className="px-3 py-2 text-small text-ink-2" data-reason>
            {shared}
          </p>
        )
      )}
      {models.map((model) => (
        <ModelRow
          key={model.id}
          model={model}
          selected={model.id === selectedModelId}
          best={model === best && !model.availabilityReason}
          uploadsId={service && `${base}-uploads`}
          sharedReason={shared === undefined ? undefined : { text: shared, id: `${base}-why` }}
        />
      ))}
    </Disclosure>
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

function ModelRow({
  model,
  selected,
  best = false,
  uploadsId,
  sharedReason,
}: {
  model: TranscriptionModelStatus;
  selected: boolean;
  // The one to pick from its family.
  best?: boolean;
  // Elements of its family's that say so for all of its models: that they upload audio, and
  // what keeps them from being used.
  uploadsId?: string;
  sharedReason?: { text: string; id: string };
}) {
  const { id, displayName, description, installed, downloading, paused, available } = model;
  const base = useId();
  const reason = available ? undefined : model.availabilityReason;
  const said = reason !== undefined && reason === sharedReason?.text;
  const described = [
    ...(uploadsId ? [uploadsId] : []),
    ...(best ? [`${base}-best`] : []),
    ...(model.customRunner ? [`${base}-runner`] : []),
    `${base}-tags`,
    ...(description ? [`${base}-description`] : []),
    ...(reason ? [said ? sharedReason.id : `${base}-reason`] : []),
  ];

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
  const percent = percentOf(model);
  return (
    <div
      data-model={id}
      className="flex min-h-11 items-center gap-4 border-grid px-3 py-2 [&:not(:first-child)]:border-t"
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
            {best && (
              <span
                id={`${base}-best`}
                className="rounded-sm bg-accent-soft px-1.5 text-caption font-medium text-accent"
              >
                Recommended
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
          {reason && !said && (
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

// "Add a custom local model…", which opens the form in its place.
function AddCustomModel({ engines }: { engines: TranscriptionState["engines"] }) {
  // Undefined until first opened. Closing gives the button the focus, so keys still reach Settings.
  const [open, setOpen] = useState<boolean>();
  if (open) return <CustomModelForm engines={engines} onClose={() => setOpen(false)} />;
  return (
    <div className="border-t border-grid px-3 py-2">
      <RowButton onClick={() => setOpen(true)} autoFocus={open === false}>
        Add a custom local model…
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

// Where the key for a service comes from: Settings > AI, or here. One given here lives only in
// this field, and leaves it as soon as it is sent.
function ServiceKey({
  service: { id, displayName, keyFrom },
  connected,
  reason,
  noteId,
}: {
  service: TranscriptionEngineInfo;
  connected: boolean;
  // Why its models can't be used.
  reason: string | undefined;
  noteId: string;
}) {
  // As in AddCustomModel.
  const [open, setOpen] = useState<boolean>();
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const label = `${displayName} API key`;
  // What this is in, once a key given here is saved: the focus then goes to the first of the
  // service's models, which Tab would pass by, since all models are one group of buttons.
  const saved = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!connected || open) return;
    saved.current?.querySelector<HTMLElement>("[data-model] input:not([disabled])")?.focus();
    saved.current = null;
  }, [connected, open]);
  const close = () => {
    setOpen(false);
    setApiKey("");
    setError(undefined);
  };
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const key = apiKey.trim();
    if (!key || saving) return;
    const { parentElement } = event.currentTarget;
    setApiKey("");
    setSaving(true);
    setError(undefined);
    try {
      await window.cal.meetings.setTranscriptionKey(id, key);
      saved.current = parentElement;
      close();
    } catch (failure) {
      setError(meetingsErrorMessage(failure));
    } finally {
      setSaving(false);
    }
  };
  if (keyFrom !== "own")
    return (
      <Row label={label} note={reason ?? "Uses the key from Settings > AI"} noteId={noteId}>
        <RowButton onClick={() => ui.set({ settingsSection: "ai" })}>Open AI settings</RowButton>
      </Row>
    );
  if (!open)
    return (
      <Row
        label={label}
        note={connected ? "Key saved and encrypted on this Mac." : reason}
        noteId={noteId}
      >
        {connected ? (
          <ConfirmButton
            label="Remove"
            of={`${displayName} key`}
            onConfirm={() => {
              // For the focus to go to the button that comes back.
              setOpen(false);
              void transcriptionActions.removeKey(id);
            }}
          />
        ) : (
          <RowButton
            label={`Add key for ${displayName}`}
            onClick={() => setOpen(true)}
            autoFocus={open === false}
          >
            Add key…
          </RowButton>
        )}
      </Row>
    );
  return (
    <form
      onSubmit={(event) => void save(event)}
      onKeyDown={closeOnEscape(close)}
      aria-label={`Add key for ${displayName}`}
      className="flex flex-col gap-2 p-3"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: the form opens on a click, to be filled in.
        autoFocus
        type="password"
        autoComplete="off"
        spellCheck={false}
        readOnly={saving}
        value={apiKey}
        onChange={(event) => setApiKey(event.target.value)}
        placeholder={label}
        aria-label={label}
        className={fieldClass}
      />
      {error && (
        <p role="alert" className="text-small text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <span id={noteId} className="flex-1 text-small text-ink-3">
          Cal keeps the key encrypted on this Mac.
        </span>
        <RowButton onClick={close}>Cancel</RowButton>
        <SubmitButton disabled={!apiKey.trim() || saving}>Save key</SubmitButton>
      </div>
    </form>
  );
}
