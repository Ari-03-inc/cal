import {
  type AiState,
  type AuthKind,
  type CatalogModel,
  groupModelsForPicker,
  type ModelGroup,
  type ModelRef,
  modelKey,
  type ProviderId,
  sameModelRef,
} from "@cal/ai";
import { Check, ChevronsUpDown, RefreshCw, Settings2, Star } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  aiActions,
  authBadge,
  chosenModel,
  connectionAccount,
  connectionIdentity,
  connectionName,
  connectionOrigin,
  providerName,
  sharesProvider,
} from "../lib/ai";
import { isMac, keyInput } from "../lib/keyboard";
import { openSettings } from "../lib/ui";
import { PickerPopover, returnFocus } from "./PickerPopover";

/*
 * Chooses a model from every connection: a small button showing the current one, and a
 * searchable list with favorites on top. What it lists comes only from `state`, so new
 * models show up as soon as a provider lists them. It keeps no choice of its own, so it can
 * set a default in Settings or a single request's model in a composer.
 */

const WIDTH = 320;
// Stars the highlighted model. ⌥S and ⌃S do too.
const STAR_KEYS = isMac ? "⌘S" : "Ctrl+S";

// The provider's first letter in a small square; no brand logos.
export function ProviderGlyph({ provider }: { provider: ProviderId }) {
  return (
    <span
      aria-hidden
      className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm bg-active text-[10px] font-semibold text-ink-2"
    >
      {providerName(provider).charAt(0)}
    </span>
  );
}

// A small gray pill for facts about a model or connection.
export function Tag({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-sm bg-active px-1 text-caption text-ink-3">{children}</span>
  );
}

export const AuthTag = ({ authKind }: { authKind: AuthKind }) => <Tag>{authBadge(authKind)}</Tag>;

// Stars a model. It never takes part in what's around it: not the row it sits on, nor a form.
export function FavoriteButton({
  model,
  favorites,
  origin,
  shortcut,
  tabIndex,
  className = "",
}: {
  model: CatalogModel;
  favorites: readonly ModelRef[];
  // Whose model it is, where its name alone could be another connection's too.
  origin?: string;
  // The keys that do the same, for the tooltip.
  shortcut?: string;
  tabIndex?: number;
  className?: string;
}) {
  const on = favorites.some((ref) => sameModelRef(ref, model));
  return (
    <button
      type="button"
      tabIndex={tabIndex}
      aria-pressed={on}
      aria-label={`Favorite ${[model.displayName, origin].filter(Boolean).join(", ")}`}
      title={`${on ? "Remove from favorites" : "Add to favorites"}${shortcut ? ` (${shortcut})` : ""}`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void aiActions.toggleFavorite(model);
      }}
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:text-ink ${
        on ? "text-warning" : "text-ink-3"
      } ${className}`}
    >
      <Star size={14} strokeWidth={1.5} absoluteStrokeWidth fill={on ? "currentColor" : "none"} />
    </button>
  );
}

interface ModelPickerProps {
  state: AiState;
  value: ModelRef | undefined;
  onChange: (model: CatalogModel) => void;
  // What the choice is for, e.g. "Ask AI in Quick Entry model".
  label: string;
  // Draws the list inside this component's parent rather than over the window. The parent
  // has to grow with its content (see PickerPopover).
  contained?: boolean;
  // The list's greatest height.
  maxHeight?: number;
  // What gets focus once a model is chosen or Escape closes the list; the button by default.
  returnFocusTo?: RefObject<HTMLElement | null>;
  // Where connections are managed; Settings > AI in this window by default.
  onManage?: () => void;
}

export function ModelPicker({
  state,
  value,
  onChange,
  label,
  contained = false,
  maxHeight,
  returnFocusTo,
  onManage = () => openSettings("ai"),
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const chosen = chosenModel(state, value);
  const text =
    chosen.kind === "model"
      ? chosen.name
      : chosen.kind === "unset"
        ? "Choose model"
        : "Reconnect or choose";
  const { connections } = state;
  const connection = chosen.kind === "model" ? chosen.connection : undefined;
  const badge = connection && authBadge(connection.authKind);
  const ambiguous = connection !== undefined && sharesProvider(connection, connections);
  const origin = connection && connectionOrigin(connection, connections);
  return (
    <div className="min-w-0">
      <button
        ref={button}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${label}: ${[text, ambiguous && origin, badge].filter(Boolean).join(", ")}`}
        title={origin && [text, origin, badge].join(" · ")}
        onClick={() => setOpen(!open)}
        className="flex h-6 max-w-60 items-center gap-1.5 rounded-full bg-raised pr-1.5 pl-1 text-small text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] transition-colors duration-100 hover:bg-hover hover:duration-0"
      >
        {chosen.kind === "model" && <ProviderGlyph provider={chosen.connection.provider} />}
        <span
          className={`truncate ${
            chosen.kind === "model"
              ? ""
              : `pl-1.5 ${chosen.kind === "unset" ? "text-ink-2" : "text-danger"}`
          }`}
        >
          {text}
        </span>
        {ambiguous && (
          <span className="max-w-20 shrink-0 truncate text-caption text-ink-3 tnum">
            {connectionIdentity(connection, connections)}
          </span>
        )}
        {chosen.kind === "model" && <AuthTag authKind={chosen.connection.authKind} />}
        <ChevronsUpDown
          size={12}
          strokeWidth={1.5}
          absoluteStrokeWidth
          className="shrink-0 text-ink-3"
        />
      </button>
      {open && (
        <ModelList
          state={state}
          value={value}
          label={label}
          contained={contained}
          maxHeight={maxHeight}
          anchor={button}
          returnFocusTo={returnFocusTo}
          onClose={() => setOpen(false)}
          onPick={(model) => {
            setOpen(false);
            returnFocus(button, returnFocusTo);
            onChange(model);
          }}
          onManage={() => {
            setOpen(false);
            onManage();
          }}
        />
      )}
    </div>
  );
}

function ModelList({
  state,
  value,
  label,
  contained,
  maxHeight,
  anchor,
  returnFocusTo,
  onClose,
  onPick,
  onManage,
}: {
  state: AiState;
  value: ModelRef | undefined;
  label: string;
  contained: boolean;
  maxHeight?: number;
  anchor: RefObject<HTMLButtonElement | null>;
  returnFocusTo?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onPick: (model: CatalogModel) => void;
  onManage: () => void;
}) {
  const { connections, models, preferences, refreshing } = state;
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  // The highlighted row, by model, so it stays put when starring one reorders the list.
  const [cursor, setCursor] = useState(value && modelKey(value));
  const groups = groupModelsForPicker(models, connections, preferences.favorites, query);
  const rows = groups.flatMap((group) => group.models);
  const at = Math.max(
    0,
    rows.findIndex((model) => modelKey(model) === cursor),
  );
  const current = rows[at];
  const currentKey = current && modelKey(current);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls whenever the highlight moves or changes row index after starring.
  useEffect(() => {
    list.current?.querySelector("[data-highlighted]")?.scrollIntoView({ block: "nearest" });
  }, [currentKey, at]);

  const move = (step: 1 | -1) => {
    const next = rows[Math.max(0, Math.min(rows.length - 1, at + step))];
    if (next) setCursor(modelKey(next));
  };
  // What starring from the keyboard did, for screen readers.
  const [starred, setStarred] = useState("");
  const isFavorite = (model: CatalogModel) =>
    preferences.favorites.some((each) => sameModelRef(each, model));
  const star = async (model: CatalogModel) => {
    const change = isFavorite(model) ? "removed from favorites" : "added to favorites";
    // The highlight follows the model to its new place.
    setCursor(modelKey(model));
    if (await aiActions.toggleFavorite(model)) setStarred(`${model.displayName} ${change}`);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // ⌥ or ⌘/⌃, but not both: AltGr is both, and types letters.
    const starring =
      event.altKey !== (event.metaKey || event.ctrlKey) &&
      keyInput(event.nativeEvent).key.toLowerCase() === "s";
    const mod = isMac ? event.metaKey : event.ctrlKey;
    if (event.key === "ArrowDown") move(1);
    else if (event.key === "ArrowUp") move(-1);
    else if (event.key === "Enter") {
      // On a focused button (Refresh models), Enter is that button's.
      if (event.target instanceof HTMLButtonElement) return;
      if (current) onPick(current);
    } else if (mod && event.key.toLowerCase() === "f") {
      search.current?.focus();
      search.current?.select();
    } else if (starring) {
      if (current && !event.repeat) void star(current);
    } else return;
    // Neither a surrounding form nor the text cursor gets these.
    event.preventDefault();
  };

  return (
    <PickerPopover
      anchor={anchor}
      width={WIDTH}
      maxHeight={maxHeight}
      returnFocusTo={returnFocusTo}
      contained={contained}
      label={label}
      onClose={onClose}
      onKeyDown={onKeyDown}
    >
      <input
        ref={search}
        // biome-ignore lint/a11y/noAutofocus: the list opens ready to be searched.
        autoFocus
        role="combobox"
        aria-expanded
        aria-controls={`${id}-list`}
        aria-activedescendant={current && `${id}-${at}`}
        aria-label="Search models"
        aria-keyshortcuts={`Alt+S ${isMac ? "Meta" : "Control"}+S`}
        placeholder="Search models"
        spellCheck={false}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          // The best match is the first one.
          setCursor(undefined);
        }}
        className="h-9 w-full shrink-0 border-b border-grid bg-transparent px-3 text-body text-ink outline-none placeholder:text-ink-3"
      />
      <span role="status" className="sr-only">
        {starred}
      </span>
      <div
        ref={list}
        id={`${id}-list`}
        role="listbox"
        aria-label={label}
        tabIndex={-1}
        // Clicks leave focus in the search field, so the keys keep working.
        onMouseDown={(event) => event.preventDefault()}
        className="min-h-0 flex-1 overflow-y-auto p-1 outline-none"
      >
        {rows.length === 0 && (
          <p className="px-3 py-6 text-center text-small text-ink-3">
            {connections.length === 0
              ? "Connect an AI provider in Settings"
              : models.length === 0
                ? "No models yet. Refresh to load them."
                : "No matching models"}
          </p>
        )}
        {groups.map((group) => (
          // biome-ignore lint/a11y/useSemanticElements: a listbox section, not a fieldset.
          <div key={groupKey(group)} role="group" aria-label={groupLabel(group, connections)}>
            <GroupHeading group={group} />
            {group.models.map((model) => {
              const index = rows.indexOf(model);
              const highlighted = index === at;
              const selected = value !== undefined && sameModelRef(value, model);
              const connection = connections.find((each) => each.id === model.connectionId);
              // The Favorites section doesn't say whose model it is.
              const origin =
                connection &&
                (group.kind === "favorites" || sharesProvider(connection, connections))
                  ? connectionOrigin(connection, connections)
                  : undefined;
              return (
                // biome-ignore lint/a11y/noStaticElementInteractions: the pointer moves the highlight, as the arrow keys do.
                <div
                  key={modelKey(model)}
                  data-highlighted={highlighted || undefined}
                  onMouseMove={() => setCursor(modelKey(model))}
                  className={`flex h-8 items-center rounded-md ${highlighted ? "bg-active" : ""}`}
                >
                  <button
                    type="button"
                    id={`${id}-${index}`}
                    role="option"
                    aria-selected={selected}
                    aria-label={[
                      model.displayName,
                      origin,
                      origin && authBadge(model.authKind),
                      !model.capabilities.verified && "Unverified",
                      isFavorite(model) && "favorited",
                    ]
                      .filter(Boolean)
                      .join(", ")}
                    tabIndex={-1}
                    title={model.modelId}
                    onClick={() => onPick(model)}
                    className="flex h-8 min-w-0 flex-1 items-center gap-2 pl-2 text-left text-body text-ink"
                  >
                    <span className="w-3 shrink-0 text-accent">
                      {selected && <Check size={12} strokeWidth={2} absoluteStrokeWidth />}
                    </span>
                    <span className="truncate">{model.displayName}</span>
                    {group.kind === "favorites" && origin && (
                      <span className="flex min-w-0 max-w-44 shrink-0 gap-1 text-caption text-ink-3">
                        <span className="truncate tnum">{origin}</span>
                        <span className="shrink-0">{authBadge(model.authKind)}</span>
                      </span>
                    )}
                    {!model.capabilities.verified && <Tag>Unverified</Tag>}
                  </button>
                  <FavoriteButton
                    model={model}
                    favorites={preferences.favorites}
                    origin={origin}
                    shortcut={STAR_KEYS}
                    tabIndex={-1}
                  />
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <footer className="flex h-9 shrink-0 items-center justify-between border-t border-grid px-1 text-small text-ink-2">
        <button
          type="button"
          disabled={refreshing.length > 0 || connections.length === 0}
          onClick={() => void aiActions.refresh()}
          className="flex h-7 items-center gap-1.5 rounded-md px-2 hover:bg-hover disabled:text-ink-3 disabled:hover:bg-transparent"
        >
          <RefreshCw
            size={12}
            strokeWidth={1.5}
            absoluteStrokeWidth
            className={refreshing.length > 0 ? "motion-safe:animate-spin" : ""}
          />
          {refreshing.length > 0 ? "Refreshing…" : "Refresh models"}
        </button>
        <button
          type="button"
          onClick={onManage}
          className="flex h-7 items-center gap-1.5 rounded-md px-2 hover:bg-hover"
        >
          <Settings2 size={12} strokeWidth={1.5} absoluteStrokeWidth />
          Manage connections
        </button>
      </footer>
    </PickerPopover>
  );
}

const groupKey = (group: ModelGroup) =>
  group.kind === "favorites" ? "favorites" : group.connection.id;

const groupName = (group: ModelGroup) =>
  group.kind === "favorites" ? "Favorites" : connectionName(group.connection);

// The same for a screen reader, which reads it without the account beside it.
const groupLabel = (group: ModelGroup, connections: AiState["connections"]) =>
  group.kind === "connection" && sharesProvider(group.connection, connections)
    ? connectionOrigin(group.connection, connections)
    : groupName(group);

// "OpenAI · Work  …72F9  API key", or "Favorites".
function GroupHeading({ group }: { group: ModelGroup }) {
  return (
    <div className="flex h-6 items-center gap-1.5 px-2 text-caption font-medium text-ink-3">
      <span className="truncate">{groupName(group)}</span>
      {group.kind === "connection" && (
        <>
          <span className="truncate font-normal tnum">{connectionAccount(group.connection)}</span>
          <AuthTag authKind={group.connection.authKind} />
          {group.connection.status === "expired" && <Tag>Expired</Tag>}
        </>
      )}
    </div>
  );
}
