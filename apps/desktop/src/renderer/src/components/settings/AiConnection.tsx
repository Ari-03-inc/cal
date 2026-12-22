import { type AiConnectionPublic, type AiState, type CatalogModel, searchModels } from "@cal/ai";
import { ChevronRight, RefreshCw } from "lucide-react";
import { useId, useState } from "react";
import {
  aiActions,
  aiErrorMessage,
  connectionAccount,
  connectionName,
  connectionOrigin,
  effortName,
  modelCountText,
  refreshedText,
} from "../../lib/ai";
import { AuthTag, FavoriteButton, ProviderGlyph, Tag } from "../ModelPicker";
import { IconButton } from "../ui";
import { ConfirmButton, RowButton } from "./controls";
import { useSignIn } from "./SignIn";

/*
 * One saved connection in Settings > AI: whose it is and who pays, how it's doing, and,
 * opened up, the models it offers. Every kind of connection looks the same here; only its
 * badge says whether it runs on a plan or an API key.
 */

const CHATGPT_USAGE = "https://chatgpt.com/settings/usage";

const STATUS = { error: "Error", expired: "Expired", disconnected: "Disconnected" };

export function AiConnection({
  state,
  connection,
}: {
  state: AiState;
  connection: AiConnectionPublic;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { status, lastError } = connection;
  const name = connectionName(connection);
  const refreshing = state.refreshing.includes(connection.id);
  const chatGpt = connection.authKind === "chatgpt_plan";
  const signIn = useSignIn(() =>
    chatGpt ? window.cal.ai.connectChatGpt(connection.id) : window.cal.ai.connectClaudeAgent(),
  );
  return (
    <div data-connection={connection.id} className="[&+&]:border-t [&+&]:border-grid">
      <div className="flex min-h-11 items-center gap-1 py-1.5 pr-3 pl-1.5">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md p-1 text-left hover:bg-hover"
        >
          <ChevronRight
            size={12}
            strokeWidth={1.5}
            absoluteStrokeWidth
            className={`shrink-0 text-ink-3 ${open ? "rotate-90" : ""}`}
          />
          <ProviderGlyph provider={connection.provider} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-body text-ink">
              <span className="truncate">{name}</span>
              <AuthTag authKind={connection.authKind} />
              <span className="truncate text-small text-ink-3 tnum">
                {connectionAccount(connection)}
              </span>
              {status !== "ready" && (
                <span className="shrink-0 rounded-full px-1.5 text-caption font-medium text-danger shadow-[inset_0_0_0_1px_currentColor]">
                  {STATUS[status]}
                </span>
              )}
            </span>
            <span className="block truncate text-small text-ink-3 tnum">
              {modelCountText(connection.modelCount)} ·{" "}
              {refreshing ? "Refreshing…" : refreshedText(connection.lastRefreshedAt)}
            </span>
          </span>
        </button>
        {signIn.waiting ? (
          <RowButton onClick={() => void window.cal.ai.cancelConnect()}>Cancel sign-in</RowButton>
        ) : (
          // An API key that stopped working is replaced by adding another.
          status === "expired" &&
          connection.authKind !== "api_key" && (
            <RowButton onClick={() => void signIn.start()}>Reconnect</RowButton>
          )
        )}
        <IconButton
          label={`Refresh ${name}`}
          disabled={refreshing}
          onClick={() => void aiActions.refresh(connection.id)}
        >
          <RefreshCw
            size={14}
            strokeWidth={1.5}
            absoluteStrokeWidth
            className={refreshing ? "motion-safe:animate-spin" : ""}
          />
        </IconButton>
        <ConfirmButton
          label="Disconnect"
          onConfirm={() => void aiActions.disconnect(connection.id)}
        />
      </div>
      {chatGpt && (status !== "expired" || signIn.waiting) && (
        <p className="px-3 pb-2 text-small text-ink-3">
          {signIn.waiting ? "Finish signing in in your browser" : "Using ChatGPT plan"} ·{" "}
          <a
            href={CHATGPT_USAGE}
            target="_blank"
            rel="noreferrer"
            className="text-accent hover:underline"
          >
            Manage usage
          </a>
        </p>
      )}
      {signIn.error && (
        <p role="alert" className="px-3 pb-2 text-small text-danger">
          {signIn.error}
        </p>
      )}
      {lastError && !signIn.waiting && !signIn.error && (
        <p className={`px-3 pb-2 text-small ${status === "ready" ? "text-ink-3" : "text-danger"}`}>
          {/* A list that couldn't be fetched leaves the connection and its old list working. */}
          {status === "ready" && "Last refresh failed. "}
          {aiErrorMessage(lastError)}
        </p>
      )}
      {open && (
        <div id={id} className="border-t border-grid">
          <Models state={state} connection={connection} />
        </div>
      )}
    </div>
  );
}

function Models({ state, connection }: { state: AiState; connection: AiConnectionPublic }) {
  const [query, setQuery] = useState("");
  const own = state.models
    .filter((model) => model.connectionId === connection.id)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const found = searchModels(own, [connection], query);
  return (
    <>
      <input
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search models"
        aria-label={`Search ${connectionName(connection)} models`}
        spellCheck={false}
        className="h-8 w-full border-b border-grid bg-transparent px-3 text-small text-ink outline-none placeholder:text-ink-3"
      />
      <ul className="max-h-64 overflow-y-auto p-1" data-dense>
        {found.length === 0 && (
          <li className="px-3 py-4 text-center text-small text-ink-3">
            {own.length === 0 ? "No models yet. Refresh to load them." : "No matching models"}
          </li>
        )}
        {found.map((model) => (
          <li
            key={model.modelId}
            className="flex h-8 items-center gap-2 rounded-md pl-2 hover:bg-hover"
          >
            <span className="truncate text-body text-ink" title={model.modelId}>
              {model.displayName}
            </span>
            <span className="flex-1" />
            <Capabilities model={model} />
            <FavoriteButton
              model={model}
              favorites={state.preferences.favorites}
              origin={connectionOrigin(connection, state.connections)}
            />
          </li>
        ))}
      </ul>
    </>
  );
}

function Capabilities({ model }: { model: CatalogModel }) {
  const { effortLevels, verified } = model.capabilities;
  const [first] = effortLevels;
  const last = effortLevels.at(-1);
  return (
    <>
      {first && last && (
        <Tag>
          {first === last
            ? `${effortName(first)} effort`
            : `${effortName(first)} to ${effortName(last)} effort`}
        </Tag>
      )}
      {!verified && <Tag>Unverified</Tag>}
    </>
  );
}
