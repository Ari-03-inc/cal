import type {
  AiCompletionResult,
  AiConnectionPublic,
  AiErrorInfo,
  AiPrivacyPrefs,
  AiRole,
  AiRunRequest,
  AiState,
  AiStreamEvent,
  ByokProviderId,
  ModelRef,
} from "@cal/ai";
import type {
  ApplicableProposal,
  CalendarSet,
  DataSource,
  ProposalLedger,
  ProposalOptions,
  ProposalReply,
  SerializedEntry,
  SetChoice,
} from "@cal/app-core";
import type { SyncedTable } from "@cal/backend/sync";
import type { CalendarSource } from "@cal/calendar-source";
import type { DayKey } from "@cal/domain";

import type { AuthState, SyncStatus } from "@cal/sync";
import type { Mode } from "@cal/theme";
import type { McpBridge } from "./mcp";
import type { MeetingsBridge } from "./meetings";

export type { AuthState, SyncStatus };

// One picture of Cal's Dock icon per mode, as PNG data URLs.
export type DockIcons = Record<Mode, string>;

/**
 * What the preload script exposes to the window as `window.cal`. The window has no
 * Node access; everything goes through these calls to the main process.
 */
export interface AppConfig {
  // Fixture mode: seeded data, fixed clock, no network (see main/fixtures.ts).
  fixture: boolean;
  // A fixed "now" in epoch ms; the window's clock starts here and runs normally.
  now?: number;
  // The app's version, e.g. "0.1.0", for Settings > About.
  version: string;
}

// The keys in effect for each command, by id, so the menu bar can show them.
export type MenuKeys = Record<string, readonly string[]>;

export interface CalBridge {
  platform: NodeJS.Platform;
  config: AppConfig;
  data: DataSource;
  // Applies a proposal in main, in one database transaction no other window can come
  // between (main/proposals.ts). Resolves with an error rather than rejecting with it; the
  // window's data source (lib/source.ts) throws it again.
  applyProposal(proposal: ApplicableProposal, options?: ProposalOptions): Promise<ProposalReply>;
  // Runs `listener` with the undo step of a proposal the capture panel applied: the panel
  // is gone by then, so the main window is where ⌘Z takes it back.
  onHistoryRecord(listener: (entry: SerializedEntry) => void): () => void;
  // An assistant's change waits for a turn between this window's own edits: `listener` gets
  // its id, and `takeHistoryTurn`, called from inside the undo history's queue, makes it.
  // Resolves with its undo step, or undefined when nothing was written (main/mcp/turns.ts).
  onHistoryTurn(listener: (id: number) => void): () => void;
  takeHistoryTurn(id: number): Promise<SerializedEntry | undefined>;
  auth: {
    state(): Promise<AuthState>;
    // Resolves with the new state, or rejects with a message the window can show.
    // Opens Google sign-in in the browser; the app hears back through its URL scheme.
    signInWithGoogle(): Promise<void>;
    // Finishes sign-in with the code from the browser page (development builds).
    submitCode(code: string): Promise<AuthState>;
    signOut(): Promise<AuthState>;
    onChange(listener: (state: AuthState) => void): () => void;
    onError(listener: (message: string) => void): () => void;
  };
  sync: {
    status(): Promise<SyncStatus>;
    onChange(listener: (status: SyncStatus) => void): () => void;
  };
  calendar: CalendarSource;
  ai: AiBridge;
  meetings: MeetingsBridge;
  // AI assistants' access to Cal on this Mac.
  mcp: McpBridge;
  // Opens the call at `url` in its app (Zoom), else in the browser. False when `url`
  // isn't a call Cal knows.
  joinMeeting(url: string): Promise<boolean>;
  // Shows the event in Apple Calendar, which can answer its invitation (Cal can't).
  openInCalendar(target: CalendarTarget): Promise<void>;
  // Menu items (Undo, ⌘K, New To-Do) arrive as command ids for the window's registry.
  onCommand(listener: (id: string) => void): () => void;
  // Gives the menu bar the commands' keys, replacing what it had; null makes the window
  // ignore every menu shortcut until the next report (while a shortcut is being recorded).
  setMenuKeys(keys: MenuKeys | null): Promise<void>;
  updates: UpdatesBridge;
  // Switches the window (and its `prefers-color-scheme`) between following the Mac,
  // light and dark.
  setTheme(theme: Theme): Promise<void>;
  // Gives this window `color` (opaque hex) as its background.
  setBackground(color: string): Promise<void>;
  // Tells main what the menu bar and notifications should show (main/desk.ts).
  setDesk(prefs: DeskPrefs): Promise<void>;
  // Gives main Cal's Dock icon as PNG data URLs, one for light and one for dark. Main shows
  // the one that suits the theme, and swaps them as it changes, until Cal quits.
  setDockIcon(icons: DockIcons): Promise<void>;
  // Runs `listener` when the menu bar or a notification asks the window for a day, and
  // at once with one asked for before the window was there.
  onReveal(listener: (target: RevealTarget) => void): () => void;
  // Runs `listener` with each proposal whose link is opened (main/mcp/links.ts), and at once
  // with those opened before anyone was listening.
  onProposal(listener: (proposalId: string) => void): () => void;
  // Runs `listener` when the window is about to close or the app to quit. The window
  // stays open until every listener's promise settles, so unsaved text can be written.
  onClosing(listener: () => Promise<void>): () => void;
  // Draws the window at `percent` of its normal size (Settings > Interface size). Applied
  // before it returns, so calling it ahead of the first render avoids a resize flash.
  setScale(percent: number): void;
  // Main couldn't make a command's key work in every app (another app holds it); the
  // payload is the binding.
  onGlobalKeyTaken(listener: (binding: string) => void): () => void;
  capture: CaptureBridge;
  // Whether macOS opens Cal at login (System Settings > Login Items is the record). Only
  // the installed app can be a login item; elsewhere it stays false.
  openAtLogin: {
    get(): Promise<boolean>;
    // Resolves with the state macOS reports after the change.
    set(open: boolean): Promise<boolean>;
  };
}

/*
 * AI connections, models and requests (main/ai). Main holds the API keys: they go in
 * through `connectApiKey` and never come back out. A call that fails rejects with a plain
 * AiErrorInfo, so check `code`; it isn't an Error.
 */
export interface AiBridge {
  state(): Promise<AiState>;
  setEnabled(enabled: boolean): Promise<AiState>;
  // null goes back to letting Cal choose. No `effort` means the provider's default.
  setDefaultModel(role: AiRole, model: ModelRef | null, effort?: string): Promise<AiState>;
  toggleFavorite(model: ModelRef): Promise<AiState>;
  setPrivacy(patch: Partial<AiPrivacyPrefs>): Promise<AiState>;
  // Checks the key by listing its models, which is free.
  connectApiKey(input: {
    provider: ByokProviderId;
    apiKey: string;
    label?: string;
  }): Promise<AiConnectionPublic>;
  // Signs in with ChatGPT in the browser; ends when the user is back or gives up. With an
  // id, signs that connection in again. Refused unless `chatGptOAuthEnabled`.
  connectChatGpt(connectionId?: string): Promise<AiConnectionPublic>;
  // Uses the Claude Code signed in on this Mac. Refused unless `claudeAgentEnabled`.
  connectClaudeAgent(): Promise<AiConnectionPublic>;
  // Gives up on either; its call then rejects with "cancelled".
  cancelConnect(): Promise<void>;
  // Shows Settings > AI in the main window, from the capture panel.
  openSettings(): Promise<void>;
  // Removes the connection and its key here, whatever happens elsewhere. The state has a
  // `notice` when a ChatGPT sign-in couldn't be confirmed as ended at OpenAI too.
  disconnect(connectionId: string): Promise<AiState>;
  // Fetches lists over 6 hours old, or all of them with `force`. A failed refresh doesn't
  // reject: it shows as the connection's `lastError`, and the old models stay.
  refreshModels(connectionId?: string, options?: { force?: boolean }): Promise<AiState>;
  clearCache(): Promise<AiState>;
  clearAllConnections(): Promise<AiState>;
  run(request: AiRunRequest): Promise<AiCompletionResult>;
  cancel(requestId: string): Promise<void>;
  onChange(listener: (state: AiState) => void): () => void;
  // Text as it is written, then "done" or "error", for requests this window made.
  onEvent(listener: (event: AiStreamEvent) => void): () => void;
}

// What the menu bar item, call notifications, the morning summary and Local MCP follow.
export interface DeskPrefs {
  // Calendars hidden by hand, and the sets main picks from as their hours come round.
  hiddenCalendars: readonly string[];
  calendarSets: readonly CalendarSet[];
  calendarSet: SetChoice;
  showDeclined: boolean;
  // Calendars whose events don't count as busy, and where new events go.
  freeCalendars: readonly string[];
  defaultCalendar: string | null;
  hour12: boolean;
  menuBar: boolean;
  callNotices: boolean;
  // Minutes after midnight, or null for none.
  morningSummary: number | null;
}

// What names an event in Apple Calendar.
export interface CalendarTarget {
  itemId: string;
  start: string;
  recurring: boolean;
  allDay: boolean;
}

// A day to show, with the event on it to open, or to set up a recording of; a settings
// page; the recording under way; or a change proposed over Remote MCP, by id.
export type RevealTarget =
  | { day: DayKey; eventId?: string; record?: boolean }
  | { settings: "ai" }
  | { recording: true };

/*
 * App updates from GitHub Releases (main/updater.ts). Main owns the state and
 * broadcasts every change; the window shows it and answers the prompt.
 */
export interface UpdatesBridge {
  state(): Promise<UpdateState>;
  onChange(listener: (state: UpdateState) => void): () => void;
  // Checks now and shows what it found, like the app menu's "Check for Updates…".
  check(): Promise<void>;
  // Downloads the available update, then quits and relaunches into it.
  install(): Promise<void>;
  // Closes the prompt; a background check won't offer the same version again this run.
  dismiss(): Promise<void>;
}

/**
 * Where an update stands. `idle` shows nothing. `checking` and `current` only follow
 * a check the user asked for; a background check goes straight from idle to
 * `available`, or stays quiet. A `failed` with a version failed while downloading or
 * installing it, so retrying installs; without one, the check itself failed.
 */
export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "current"; version: string }
  | { status: "available"; version: string; current: string }
  | { status: "downloading"; version: string; percent: number }
  | { status: "installing"; version: string }
  | { status: "failed"; message: string; version?: string };

/*
 * Quick Entry from any app: a floating panel that main shows on a global hotkey. The
 * panel window is the renderer loaded with ?surface=capture.
 */
export interface CaptureBridge {
  // Shows the panel (the main window's "Quick Entry from Any App" command).
  open(): Promise<void>;
  // Hides the panel; focus goes back to the app that had it.
  hide(): Promise<void>;
  // The panel's content size in window points, so main can fit the window to it.
  setSize(width: number, height: number): Promise<void>;
  // The panel was hidden: whatever it showed should start fresh next time.
  onReset(listener: () => void): () => void;
}

// The command whose keys main registers system-wide to open the capture panel.
export const CAPTURE_COMMAND = "task.captureAnywhere";

export type Theme = "system" | "light" | "dark";

// IPC channel names, shared by main and preload.
export const channels = {
  config: "cal:config",
  data: "cal:data",
  dataChanged: "cal:data-changed",
  applyProposal: "cal:apply-proposal",
  historyRecord: "cal:history-record",
  // The main window asks for capture-panel undo steps recorded while it was closed.
  historyRecordTake: "cal:history-record-take",
  historyTurn: "cal:history-turn",
  historyTurnTake: "cal:history-turn-take",
  auth: "cal:auth",
  authChanged: "cal:auth-changed",
  // A sign-in that came back through the URL scheme failed; the payload is the message.
  authError: "cal:auth-error",
  syncStatus: "cal:sync-status",
  syncChanged: "cal:sync-changed",
  calendar: "cal:calendar",
  calendarChanged: "cal:calendar-changed",
  aiCall: "cal:ai",
  aiChanged: "cal:ai-changed",
  aiEvent: "cal:ai-event",
  aiSettings: "cal:ai-settings",
  meetings: "cal:meetings",
  meetingsChanged: "cal:meetings-changed",
  // Apart from the state: ten a second while recording.
  meetingsLevels: "cal:meetings-levels",
  transcriptionChanged: "cal:transcription-changed",
  meetingNotesChanged: "cal:meeting-notes-changed",
  mcp: "cal:mcp",
  mcpChanged: "cal:mcp-changed",
  theme: "cal:theme",
  background: "cal:background",
  // Main asks the window to finish up before closing; the window answers when it has.
  closing: "cal:closing",
  closeReady: "cal:close-ready",
  menuKeys: "cal:menu-keys",
  updateState: "cal:update-state",
  updateChanged: "cal:update-changed",
  updateCheck: "cal:update-check",
  updateInstall: "cal:update-install",
  updateDismiss: "cal:update-dismiss",
  scale: "cal:scale",
  globalKeyTaken: "cal:global-key-taken",
  captureOpen: "cal:capture-open",
  captureHide: "cal:capture-hide",
  captureSize: "cal:capture-size",
  captureReset: "cal:capture-reset",
  openAtLogin: "cal:open-at-login",
  joinMeeting: "cal:join-meeting",
  openInCalendar: "cal:open-in-calendar",
  desk: "cal:desk",
  dockIcon: "cal:dock-icon",
  reveal: "cal:reveal",
  // The window asks for a reveal made before it was listening.
  revealTake: "cal:reveal-take",
  proposal: "cal:proposal",
  // The window is listening for links to proposals, and asks for those that came before.
  proposalTake: "cal:proposal-take",
} as const;

// A call to the DataSource, or to its ledger, sent over IPC: the method name and its arguments.
type DataMethods = Omit<DataSource, "subscribe" | "ledger" | "applyProposal"> &
  Omit<ProposalLedger, "serialize">;
export type DataCall = {
  [K in keyof DataMethods]: { method: K; args: Parameters<DataMethods[K]> };
}[keyof DataMethods];

export type CalendarCall = {
  [K in Exclude<keyof CalendarSource, "onChange">]: {
    method: K;
    args: Parameters<CalendarSource[K]>;
  };
}[Exclude<keyof CalendarSource, "onChange">];

type AiMethods = Omit<AiBridge, "onChange" | "onEvent" | "openSettings">;
export type AiCall = {
  [K in keyof AiMethods]: { method: K; args: Parameters<AiMethods[K]> };
}[keyof AiMethods];
export type AiReply = { ok: true; value: unknown } | { ok: false; error: AiErrorInfo };

export type AuthCall =
  | { method: "state"; args: [] }
  | { method: "signInWithGoogle"; args: [] }
  | { method: "submitCode"; args: [string] }
  | { method: "signOut"; args: [] };

export type DataChanged = readonly SyncedTable[];
