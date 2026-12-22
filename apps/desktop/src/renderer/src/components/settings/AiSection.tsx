import {
  type AiPrivacyPrefs,
  type AiRole,
  type AiState,
  type ByokProviderId,
  normalizeEffort,
  sameModelRef,
} from "@cal/ai";
import { TriangleAlert } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import type { Account } from "../../lib/account";
import {
  aiActions,
  aiErrorMessage,
  chosenModel,
  providerName,
  refreshStaleModels,
  useAiState,
} from "../../lib/ai";
import { ModelEffort } from "../ModelEffort";
import { ModelPicker } from "../ModelPicker";
import { Segmented, Switch } from "../ui";
import { AiConnection } from "./AiConnection";
import { ConfirmButton, Group, Row, RowButton } from "./controls";
import { McpSection } from "./McpSection";
import { SignInRow } from "./SignIn";

/*
 * Settings > AI: the switch everything else depends on, the connections and their models,
 * which model does what, what a request may include, and what assistants outside Cal may do
 * with it. The settings themselves stay on this Mac.
 */

const PROVIDERS: readonly ByokProviderId[] = ["openai", "anthropic", "gemini", "xai"];

const ROLES: readonly { role: AiRole; label: string; note: string }[] = [
  { role: "fast", label: "Fast", note: "Quick Entry, finding dates and simple edits" },
  { role: "smart", label: "Smart", note: "Ask Cal, planning and constraints" },
];

const PRIVACY: readonly { key: keyof AiPrivacyPrefs; label: string; note: string }[] = [
  {
    key: "includeEventTitles",
    label: "Include event titles",
    note: "Otherwise requests leave event names out",
  },
  {
    key: "includeEventNotes",
    label: "Include event notes",
    note: "The notes written on events",
  },
  {
    key: "shareAvailability",
    label: "Share free/busy availability when requested",
    note: "Only the times you're busy, and only for requests that need them",
  },
];

export function AiSection({ account }: { account: Account }) {
  const { state, loading } = useAiState();
  const enabled = state?.enabled ?? false;
  // Opening this section, or turning AI on in it, fetches the lists that are due.
  useEffect(() => {
    if (enabled) refreshStaleModels();
  }, [enabled]);

  if (!state)
    return loading ? null : (
      <p role="alert" className="text-body text-ink-2">
        Cal couldn't read its AI settings. Quit and open Cal again.
      </p>
    );
  const { connections, preferences, vaultAvailable, claudeAgentEnabled, chatGptOAuthEnabled } =
    state;
  return (
    <>
      <Group>
        <Row
          label="AI features"
          note={
            enabled
              ? "Turning this off stops AI requests and model updates. Your connections stay saved."
              : "AI requests and automatic model updates are off. You can still connect accounts and refresh models manually."
          }
        >
          <Switch
            checked={enabled}
            onChange={(value) => void aiActions.setEnabled(value)}
            label="AI features"
          />
        </Row>
      </Group>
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
      <Group title="Connections">
        {connections.map((connection) => (
          <AiConnection key={connection.id} state={state} connection={connection} />
        ))}
        <div className={connections.length > 0 ? "border-t border-grid" : ""}>
          {chatGptOAuthEnabled && (
            <SignInRow
              label="ChatGPT"
              note="Use the plan you already have, within its limits"
              action="Sign in with ChatGPT"
              waitingNote="Finish signing in in your browser"
              disabled={!vaultAvailable}
              connect={() => window.cal.ai.connectChatGpt()}
            />
          )}
          {claudeAgentEnabled && (
            <SignInRow
              label="Claude Code"
              note="Use the Claude plan signed in to Claude Code on this Mac"
              action="Connect"
              waitingNote="Asking Claude Code who is signed in"
              connect={() => window.cal.ai.connectClaudeAgent()}
            />
          )}
          <AddApiKey
            disabled={!vaultAvailable}
            note={
              connections.length === 0
                ? "Use your own OpenAI, Anthropic, Google Gemini or xAI account"
                : undefined
            }
          />
        </div>
      </Group>
      <Group title="Default models">
        {ROLES.map(({ role, label, note }) => (
          <DefaultModel key={role} state={state} role={role} label={label} note={note} />
        ))}
      </Group>
      <Group title="Privacy">
        {PRIVACY.map(({ key, label, note }) => (
          <Row key={key} label={label} note={note}>
            <Switch
              checked={preferences.privacy[key]}
              onChange={(value) => void aiActions.setPrivacy({ [key]: value })}
              label={label}
            />
          </Row>
        ))}
      </Group>
      <McpSection account={account} />
      <Group title="Storage">
        <Row label="Cached models" note="The model lists can be fetched again at any time">
          <RowButton onClick={() => void aiActions.clearCache()}>Clear cached models</RowButton>
        </Row>
        <Row
          label="Saved connections"
          note="Deletes every API key and sign-in from this Mac, with your default models and favorites"
        >
          <ConfirmButton
            label="Remove saved connections"
            confirm="Remove all"
            onConfirm={() => void aiActions.clearAllConnections()}
          />
        </Row>
      </Group>
    </>
  );
}

function DefaultModel({
  state,
  role,
  label,
  note,
}: {
  state: AiState;
  role: AiRole;
  label: string;
  note: string;
}) {
  const saved = state.preferences.defaults[role];
  const model = saved && state.models.find((each) => sameModelRef(each, saved.model));
  const disconnected = chosenModel(state, saved?.model).kind === "disconnected";
  return (
    <Row label={label} note={disconnected ? "Connection disconnected. Choose a model." : note}>
      <ModelPicker
        state={state}
        value={saved?.model}
        label={`${label} model`}
        onChange={(next) =>
          void aiActions.setDefaultModel(role, next, normalizeEffort(next, saved?.effort))
        }
      />
      <ModelEffort
        model={disconnected ? undefined : model}
        value={saved?.effort}
        label={`${label} model effort`}
        onChange={(effort) => saved && void aiActions.setDefaultModel(role, saved.model, effort)}
      />
    </Row>
  );
}

// "Add API key…", which opens the form in its place.
function AddApiKey({ disabled, note }: { disabled: boolean; note?: string }) {
  const [open, setOpen] = useState(false);
  if (open && !disabled) return <ApiKeyForm onClose={() => setOpen(false)} />;
  return (
    <Row label="Add API key" note={note}>
      <RowButton disabled={disabled} onClick={() => setOpen(true)}>
        Add…
      </RowButton>
    </Row>
  );
}

/*
 * Takes an API key to main, which checks and encrypts it. The key lives only in this form's
 * state, and leaves it as soon as it is sent, whether or not it's accepted. Closing the form
 * or choosing another provider forgets it too, so one provider's key can't go to another.
 */
function ApiKeyForm({ onClose }: { onClose: () => void }) {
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
      className="flex flex-col gap-2 p-3"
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
          Mac.
        </span>
        {/* A check under way would still connect, so there is no cancelling it. */}
        <RowButton onClick={onClose} disabled={checking}>
          Cancel
        </RowButton>
        <button
          type="submit"
          disabled={!ready}
          className="h-6 rounded-md bg-accent-solid px-2.5 text-small font-medium text-white disabled:opacity-50"
        >
          {checking ? "Checking key…" : "Connect"}
        </button>
      </div>
    </form>
  );
}
