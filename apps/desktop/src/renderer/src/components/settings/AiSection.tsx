import {
  type AiPrivacyPrefs,
  type AiRole,
  type AiState,
  type ByokProviderId,
  normalizeEffort,
  type RoleChoice,
  roleChoice,
} from "@cal/ai";
import { Check, TriangleAlert } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import {
  aiActions,
  aiErrorMessage,
  providerName,
  refreshStaleModels,
  useAiState,
} from "../../lib/ai";
import { ModelEffort } from "../ModelEffort";
import { ModelPicker } from "../ModelPicker";
import { Segmented, Switch } from "../ui";
import { AiConnection } from "./AiConnection";
import {
  ConfirmButton,
  Disclosure,
  DisclosureButton,
  Group,
  Intro,
  Row,
  RowButton,
  SubmitButton,
} from "./controls";
import { SignInRow, useSignIn } from "./SignIn";

/*
 * Settings > AI: Cal's own AI. Without an account it is little more than the ways to connect
 * one; with one, the switch everything depends on, the accounts, which model does what, and
 * what a request may include. The settings themselves stay on this Mac. Assistants outside
 * Cal are in Settings > Connected apps.
 */

const PROVIDERS: readonly ByokProviderId[] = ["openai", "anthropic", "gemini", "xai"];

const ROLES: readonly { role: AiRole; label: string }[] = [
  { role: "fast", label: "Ask AI in Quick Entry" },
  { role: "smart", label: "Meeting notes" },
];

const PRIVACY: readonly { key: keyof AiPrivacyPrefs; label: string; note: string }[] = [
  {
    key: "includeEventTitles",
    label: "Event names",
    note: "Otherwise requests leave event names out",
  },
  { key: "includeEventNotes", label: "Event notes", note: "The notes written on events" },
  {
    key: "shareAvailability",
    label: "When you're busy",
    note: "Only the times, and only for requests that need them",
  },
];

export function AiSection() {
  const { state, loading } = useAiState();
  const enabled = state?.enabled ?? false;
  // Opening this section, or turning AI on in it, fetches the lists that are due.
  useEffect(() => {
    if (enabled) refreshStaleModels();
  }, [enabled]);

  // Whether the first account was connected while this was open, which turned AI on.
  const connected = state ? state.connections.length > 0 : undefined;
  const [wasConnected, setWasConnected] = useState(connected);
  const [justTurnedOn, setJustTurnedOn] = useState(false);
  if (connected !== wasConnected) {
    setWasConnected(connected);
    setJustTurnedOn(wasConnected === false && connected === true);
  }

  if (!state)
    return loading ? null : (
      <p role="alert" className="text-body text-ink-2">
        Cal couldn't read its AI settings. Quit and open Cal again.
      </p>
    );
  const { connections, preferences, vaultAvailable } = state;
  const { privacy } = preferences;
  // A switch left on stays in sight, so it can always be turned off.
  const showPrivacy = (connected && enabled) || PRIVACY.some(({ key }) => privacy[key]);
  return (
    <>
      <Intro>Cal's own AI for Quick Entry, Ask AI, and meeting notes.</Intro>
      {connected && (
        <Group>
          <Row
            label="AI in Cal"
            note={
              !enabled
                ? "AI is off, and your accounts stay saved. Transcription with a key added in Meetings still works."
                : justTurnedOn
                  ? undefined // Said just below.
                  : "AI is on. You can turn it off anytime, and your accounts stay saved."
            }
          >
            <Switch
              checked={enabled}
              onChange={(value) => {
                setJustTurnedOn(false);
                void aiActions.setEnabled(value);
              }}
              label="AI in Cal"
            />
          </Row>
        </Group>
      )}
      {/* Always there, so screen readers hear what appears in it. */}
      <div role="status">
        {connected && enabled && justTurnedOn && (
          <p className="-mt-4 mb-6 flex gap-2 px-3 text-small text-ink-2">
            <Check
              size={14}
              strokeWidth={1.5}
              absoluteStrokeWidth
              className="mt-px shrink-0 text-success"
            />
            AI is now on. You can turn it off anytime here.
          </p>
        )}
      </div>
      {!vaultAvailable && (
        <p
          role="alert"
          className="mb-6 flex gap-2 rounded-lg bg-hover px-3 py-2 text-small text-ink-2"
        >
          <TriangleAlert
            size={14}
            strokeWidth={1.5}
            absoluteStrokeWidth
            className="mt-px shrink-0 text-warning"
          />
          Encrypted storage (macOS Keychain) isn't available, so Cal can't save API keys or
          sign-ins. Cal never stores them unencrypted.
        </p>
      )}
      <Group title={connected ? "Accounts" : "Use AI in Cal"}>
        {connections.map((connection) => (
          <AiConnection key={connection.id} state={state} connection={connection} />
        ))}
        {/* The same one before and after the first account, so a sign-in still waiting for the
            browser, or a key half typed, carries on when another account connects. */}
        <AddAccount key="add" state={state} first={!connected} />
      </Group>
      {connected && enabled && (
        <Group title="Models">
          {ROLES.map(({ role, label }) => (
            <RoleModel key={role} state={state} role={role} label={label} />
          ))}
        </Group>
      )}
      {showPrivacy && (
        <Group title="What AI can see">
          {PRIVACY.map(({ key, label, note }) => (
            <Row key={key} label={label} note={note}>
              <Switch
                checked={privacy[key]}
                onChange={(value) => void aiActions.setPrivacy({ [key]: value })}
                label={label}
              />
            </Row>
          ))}
        </Group>
      )}
      <Group>
        {/* Always there: what is left of accounts Cal can't show has to be removable too. */}
        <Disclosure label="Advanced">
          {connected &&
            enabled &&
            ROLES.map(({ role, label }) => (
              <RoleEffort key={role} state={state} role={role} label={label} />
            ))}
          <Row label="Cached models" note="The model lists can be fetched again at any time">
            <RowButton onClick={() => void aiActions.clearCache()}>Clear cached models</RowButton>
          </Row>
          <Row
            label="Saved accounts"
            note="Deletes the API keys and sign-ins added here, with your chosen models and favorites. Keys added in Meetings stay."
          >
            <ConfirmButton
              label="Remove all accounts"
              confirm="Remove all"
              onConfirm={() => void aiActions.clearAllConnections()}
            />
          </Row>
        </Disclosure>
      </Group>
    </>
  );
}

// What there is to say about a role's model besides its name.
const CHOICE_NOTES: Record<RoleChoice["kind"], string | undefined> = {
  saved: undefined,
  fallback: "Saved model unavailable. Using this model.",
  auto: "Chosen automatically",
  disconnected: "Connection disconnected. Choose a model.",
  undecided: "Choose which account to use",
  unavailable: "No models yet. Refresh or reconnect your account.",
};

function RoleModel({ state, role, label }: { state: AiState; role: AiRole; label: string }) {
  const choice = roleChoice(state, role);
  const effort = "effort" in choice ? choice.effort : undefined;
  // The first list of an account that just connected is still on its way.
  const loading = choice.kind === "unavailable" && state.refreshing.length > 0;
  return (
    <Row label={label} note={loading ? "Loading models…" : CHOICE_NOTES[choice.kind]}>
      <ModelPicker
        state={state}
        value={"ref" in choice ? choice.ref : undefined}
        label={`${label} model`}
        onChange={(next) =>
          void aiActions.setDefaultModel(role, next, normalizeEffort(next, effort))
        }
      />
    </Row>
  );
}

function RoleEffort({ state, role, label }: { state: AiState; role: AiRole; label: string }) {
  const choice = roleChoice(state, role);
  const model = "model" in choice ? choice.model : undefined;
  const name = `${label} thinking effort`;
  const settable = model !== undefined && model.capabilities.effortLevels.length > 0;
  return (
    <Row
      label={name}
      note={
        settable
          ? `How hard ${model.displayName} thinks`
          : model
            ? `${model.displayName} has no setting for this`
            : "Choose a model first"
      }
    >
      <ModelEffort
        model={model}
        value={"effort" in choice ? choice.effort : undefined}
        label={name}
        // An effort belongs to a model, so one Cal chose becomes the user's choice.
        onChange={(effort) => model && void aiActions.setDefaultModel(role, model, effort)}
      />
    </Row>
  );
}

/*
 * The ways to connect an account: all of them at first, and later behind "Add another
 * account". One that is under way or went wrong shows either way, and so does a key being
 * typed: below what the button opens and closes, so that "collapsed" is true of all of that.
 */
function AddAccount({ state, first }: { state: AiState; first: boolean }) {
  const { vaultAvailable, chatGptOAuthEnabled, claudeAgentEnabled } = state;
  const [adding, setAdding] = useState(false);
  const [typingKey, setTypingKey] = useState(false);
  const chatGpt = useSignIn(() => window.cal.ai.connectChatGpt());
  const claude = useSignIn(() => window.cal.ai.connectClaudeAgent());
  const id = useId();
  const all = first || adding;
  const active = ({ waiting, error }: typeof chatGpt) => waiting || error !== null;
  const onConnected = () => setAdding(false);
  const turnsOn = first ? " Connecting turns AI on." : "";
  const typing = typingKey && vaultAvailable;
  const chatGptRow = chatGptOAuthEnabled && (
    <SignInRow
      label="ChatGPT"
      note={`Uses your ChatGPT plan. No API key needed.${turnsOn}`}
      action="Sign in with ChatGPT"
      waitingNote="Finish signing in in your browser"
      disabled={!vaultAvailable}
      primary={first}
      signIn={chatGpt}
      onConnected={onConnected}
    />
  );
  const claudeRow = claudeAgentEnabled && (
    <SignInRow
      label="Claude Code"
      note={`Uses the Claude plan signed in to Claude Code on this Mac.${turnsOn}`}
      action="Connect"
      waitingNote="Asking Claude Code who is signed in"
      signIn={claude}
      onConnected={onConnected}
    />
  );
  const below = "not-empty:border-t not-empty:border-grid";
  return (
    <div className="[&+&]:border-t [&+&]:border-grid">
      {!first && (
        <DisclosureButton
          label="Add another account"
          open={adding}
          controls={id}
          onToggle={() => setAdding(!adding)}
        />
      )}
      <div id={id} className={first ? "" : below}>
        {all && (
          <>
            {chatGptRow}
            {claudeRow}
            {!typing && (
              <Row
                label={first && chatGptOAuthEnabled ? "Use an API key instead" : "Use an API key"}
                note={`Your own OpenAI, Anthropic, Google Gemini or xAI key.${turnsOn}`}
              >
                <RowButton disabled={!vaultAvailable} onClick={() => setTypingKey(true)}>
                  Add key…
                </RowButton>
              </Row>
            )}
          </>
        )}
      </div>
      {/* Nothing is above it when a key is the only way to connect a first account. */}
      <div className={first && !chatGptRow && !claudeRow ? "" : below}>
        {!all && active(chatGpt) && chatGptRow}
        {!all && active(claude) && claudeRow}
        {typing && (
          <ApiKeyForm first={first} onClose={() => setTypingKey(false)} onConnected={onConnected} />
        )}
      </div>
    </div>
  );
}

/*
 * Takes an API key to main, which checks and encrypts it. The key lives only in this form's
 * state, and leaves it as soon as it is sent, whether or not it's accepted. Closing the form
 * or choosing another provider forgets it too, so one provider's key can't go to another.
 */
function ApiKeyForm({
  first,
  onClose,
  onConnected,
}: {
  first: boolean;
  onClose: () => void;
  onConnected: () => void;
}) {
  const [provider, setProvider] = useState<ByokProviderId>("openai");
  const [apiKey, setApiKey] = useState("");
  const [label, setLabel] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = apiKey.trim() !== "" && !checking;

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const key = apiKey.trim();
    setApiKey("");
    setChecking(true);
    setError(null);
    try {
      await window.cal.ai.connectApiKey({
        provider,
        apiKey: key,
        ...(label.trim() && { label: label.trim() }),
      });
      onConnected();
      onClose();
    } catch (reason) {
      setError(aiErrorMessage(reason));
      setChecking(false);
    }
  };
  const field =
    "h-7 min-w-0 rounded-md bg-hover px-2 text-body text-ink outline-none placeholder:text-ink-3 focus-visible:shadow-[inset_0_0_0_2px_var(--cal-accent)]";
  return (
    <form
      onSubmit={(event) => void connect(event)}
      className="flex flex-col gap-2 border-grid p-3 not-first:border-t"
      aria-label="Add API key"
    >
      <div className="flex">
        <Segmented
          value={provider}
          options={PROVIDERS.map((value) => ({ value, label: providerName(value) }))}
          // The key being checked is already on its way to the chosen one.
          onChange={(next) => {
            if (checking || next === provider) return;
            setProvider(next);
            setApiKey("");
            setError(null);
          }}
          label="Provider"
        />
      </div>
      <div className="flex gap-2">
        <input
          // biome-ignore lint/a11y/noAutofocus: the form opens on a click, to be filled in.
          autoFocus
          type="password"
          autoComplete="off"
          spellCheck={false}
          disabled={checking}
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={`${providerName(provider)} API key`}
          aria-label="API key"
          className={`${field} flex-[2]`}
        />
        <input
          autoComplete="off"
          disabled={checking}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="Label (optional)"
          aria-label="Label"
          className={`${field} flex-1`}
        />
      </div>
      {error && (
        <p role="alert" className="text-small text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <span className="flex-1 text-small text-ink-3">
          Cal checks the key by listing its models, which is free, and keeps it encrypted on this
          Mac.{first && " Connecting turns AI on."}
        </span>
        {/* A check under way would still connect, so there is no cancelling it. */}
        <RowButton onClick={onClose} disabled={checking}>
          Cancel
        </RowButton>
        <SubmitButton disabled={!ready}>{checking ? "Checking key…" : "Connect"}</SubmitButton>
      </div>
    </form>
  );
}
