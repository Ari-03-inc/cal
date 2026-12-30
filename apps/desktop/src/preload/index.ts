import type { AiState, AiStreamEvent } from "@cal/ai";
import type { DataSource, SerializedEntry } from "@cal/app-core";
import type { CalendarSource } from "@cal/calendar-source";
import { contextBridge, type IpcRendererEvent, ipcRenderer, webFrame } from "electron";
import {
  type AiBridge,
  type AiCall,
  type AuthCall,
  type AuthState,
  type CalBridge,
  type CalendarCall,
  channels,
  type DataCall,
  type DataChanged,
  type MenuKeys,
  type RevealTarget,
  type SyncStatus,
  type Theme,
  type UpdateState,
} from "../shared/api";
import type { McpBridge, McpMethod, McpReply, McpState } from "../shared/mcp";
import type {
  MeetingsBridge,
  MeetingsMethod,
  MeetingsReply,
  MeetingsState,
  NotesState,
  RecordingLevels,
  TranscriptionState,
} from "../shared/meetings";

// Subscribes to a main-process broadcast; returns an unsubscribe.
function listen<T>(channel: string, listener: (payload: T) => void) {
  const handler = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.off(channel, handler);
  };
}

// What the window wants done before it closes. Main waits for the answer, so with
// nothing registered the answer goes straight back.
const closing = new Set<() => Promise<void>>();
ipcRenderer.on(channels.closing, () => {
  void Promise.allSettled([...closing].map((listener) => listener())).then(() =>
    ipcRenderer.send(channels.closeReady),
  );
});

const callData = (call: DataCall) => ipcRenderer.invoke(channels.data, call);
const callCalendar = (call: CalendarCall) => ipcRenderer.invoke(channels.calendar, call);
const callAuth = (call: AuthCall): Promise<AuthState> => ipcRenderer.invoke(channels.auth, call);

// IPC returns `any`; these wrappers restore each method's declared type from DataSource.
const data: DataSource = {
  list: (...args) => callData({ method: "list", args }),
  get: (...args) => callData({ method: "get", args }),
  insert: (...args) => callData({ method: "insert", args }),
  update: (...args) => callData({ method: "update", args }),
  remove: (...args) => callData({ method: "remove", args }),
  subscribe: (listener) => listen<DataChanged>(channels.dataChanged, listener),
  ledger: {
    isApplied: (...args) => callData({ method: "isApplied", args }),
    markApplied: (...args) => callData({ method: "markApplied", args }),
    isDeleted: (...args) => callData({ method: "isDeleted", args }),
  },
};

const calendar: CalendarSource = {
  access: (...args) => callCalendar({ method: "access", args }),
  requestAccess: (...args) => callCalendar({ method: "requestAccess", args }),
  calendars: (...args) => callCalendar({ method: "calendars", args }),
  events: (...args) => callCalendar({ method: "events", args }),
  createEvent: (...args) => callCalendar({ method: "createEvent", args }),
  updateEvent: (...args) => callCalendar({ method: "updateEvent", args }),
  deleteEvent: (...args) => callCalendar({ method: "deleteEvent", args }),
  onChange: (listener) => listen<null>(channels.calendarChanged, () => listener()),
};

const callAi = async (call: AiCall) => {
  const reply = await ipcRenderer.invoke(channels.aiCall, call);
  // The window would get an Error without its code, but plain objects cross whole.
  if (!reply.ok) throw reply.error;
  return reply.value;
};

const ai: AiBridge = {
  state: (...args) => callAi({ method: "state", args }),
  setEnabled: (...args) => callAi({ method: "setEnabled", args }),
  setDefaultModel: (...args) => callAi({ method: "setDefaultModel", args }),
  toggleFavorite: (...args) => callAi({ method: "toggleFavorite", args }),
  setPrivacy: (...args) => callAi({ method: "setPrivacy", args }),
  connectApiKey: (...args) => callAi({ method: "connectApiKey", args }),
  connectChatGpt: (...args) => callAi({ method: "connectChatGpt", args }),
  connectClaudeAgent: (...args) => callAi({ method: "connectClaudeAgent", args }),
  cancelConnect: (...args) => callAi({ method: "cancelConnect", args }),
  openSettings: () => ipcRenderer.invoke(channels.aiSettings),
  disconnect: (...args) => callAi({ method: "disconnect", args }),
  refreshModels: (...args) => callAi({ method: "refreshModels", args }),
  clearCache: (...args) => callAi({ method: "clearCache", args }),
  clearAllConnections: (...args) => callAi({ method: "clearAllConnections", args }),
  run: (...args) => callAi({ method: "run", args }),
  cancel: (...args) => callAi({ method: "cancel", args }),
  onChange: (listener) => listen<AiState>(channels.aiChanged, listener),
  onEvent: (listener) => listen<AiStreamEvent>(channels.aiEvent, listener),
};

const invokeMeetings = async (method: MeetingsMethod, args: unknown[]): Promise<unknown> => {
  const reply: MeetingsReply = await ipcRenderer.invoke(channels.meetings, { method, args });
  // As in `callAi`.
  if (!reply.ok) throw reply.error;
  return reply.value;
};
// Main answers each method with what MeetingsBridge declares for it (main/meetings/ipc.ts).
const callMeetings = <K extends MeetingsMethod>(method: K, args: Parameters<MeetingsBridge[K]>) =>
  invokeMeetings(method, args) as ReturnType<MeetingsBridge[K]>;

const meetings: MeetingsBridge = {
  state: (...args) => callMeetings("state", args),
  permissions: (...args) => callMeetings("permissions", args),
  requestMicAccess: (...args) => callMeetings("requestMicAccess", args),
  listApps: (...args) => callMeetings("listApps", args),
  listInputs: (...args) => callMeetings("listInputs", args),
  start: (...args) => callMeetings("start", args),
  pause: (...args) => callMeetings("pause", args),
  resume: (...args) => callMeetings("resume", args),
  setMicMuted: (...args) => callMeetings("setMicMuted", args),
  stop: (...args) => callMeetings("stop", args),
  continuePastEnd: (...args) => callMeetings("continuePastEnd", args),
  listMeetings: (...args) => callMeetings("listMeetings", args),
  getMeeting: (...args) => callMeetings("getMeeting", args),
  findForEvent: (...args) => callMeetings("findForEvent", args),
  planForEvent: (...args) => callMeetings("planForEvent", args),
  updateNotes: (...args) => callMeetings("updateNotes", args),
  deleteMeeting: (...args) => callMeetings("deleteMeeting", args),
  searchTranscripts: (...args) => callMeetings("searchTranscripts", args),
  setPrefs: (...args) => callMeetings("setPrefs", args),
  transcriptionState: (...args) => callMeetings("transcriptionState", args),
  selectTranscriptionModel: (...args) => callMeetings("selectTranscriptionModel", args),
  downloadModel: (...args) => callMeetings("downloadModel", args),
  pauseDownload: (...args) => callMeetings("pauseDownload", args),
  cancelDownload: (...args) => callMeetings("cancelDownload", args),
  deleteModel: (...args) => callMeetings("deleteModel", args),
  registerCustomModel: (...args) => callMeetings("registerCustomModel", args),
  removeCustomModel: (...args) => callMeetings("removeCustomModel", args),
  setTranscriptionKey: (...args) => callMeetings("setTranscriptionKey", args),
  retryTranscription: (...args) => callMeetings("retryTranscription", args),
  retryCleanup: (...args) => callMeetings("retryCleanup", args),
  setTranscriptionPrefs: (...args) => callMeetings("setTranscriptionPrefs", args),
  onChange: (listener) => listen<MeetingsState>(channels.meetingsChanged, listener),
  onLevels: (listener) => listen<RecordingLevels>(channels.meetingsLevels, listener),
  onTranscriptionChange: (listener) =>
    listen<TranscriptionState>(channels.transcriptionChanged, listener),
  notesState: (...args) => callMeetings("notesState", args),
  summarizeMeeting: (...args) => callMeetings("summarizeMeeting", args),
  cancelSummary: (...args) => callMeetings("cancelSummary", args),
  saveTemplate: (...args) => callMeetings("saveTemplate", args),
  resetTemplate: (...args) => callMeetings("resetTemplate", args),
  deleteTemplate: (...args) => callMeetings("deleteTemplate", args),
  setNotesPrefs: (...args) => callMeetings("setNotesPrefs", args),
  setProposalStatus: (...args) => callMeetings("setProposalStatus", args),
  updateProposalPayload: (...args) => callMeetings("updateProposalPayload", args),
  publishSummary: (...args) => callMeetings("publishSummary", args),
  unpublishSummary: (...args) => callMeetings("unpublishSummary", args),
  removeAllSyncedSummaries: (...args) => callMeetings("removeAllSyncedSummaries", args),
  onNotesChange: (listener) => listen<NotesState>(channels.meetingNotesChanged, listener),
};

const invokeMcp = async (method: McpMethod, args: unknown[]): Promise<unknown> => {
  const reply: McpReply = await ipcRenderer.invoke(channels.mcp, { method, args });
  // As in `callAi`.
  if (!reply.ok) throw reply.error;
  return reply.value;
};
// As in `callMeetings` (main/mcp/ipc.ts).
const callMcp = <K extends McpMethod>(method: K, args: Parameters<McpBridge[K]>) =>
  invokeMcp(method, args) as ReturnType<McpBridge[K]>;

const mcp: McpBridge = {
  state: (...args) => callMcp("state", args),
  setPrefs: (...args) => callMcp("setPrefs", args),
  installClaudeDesktop: (...args) => callMcp("installClaudeDesktop", args),
  fetchRemoteProposal: (...args) => callMcp("fetchRemoteProposal", args),
  claimRemoteProposal: (...args) => callMcp("claimRemoteProposal", args),
  releaseRemoteProposal: (...args) => callMcp("releaseRemoteProposal", args),
  applyRemoteProposal: (...args) => callMcp("applyRemoteProposal", args),
  markRemoteProposalFinalized: (...args) => callMcp("markRemoteProposalFinalized", args),
  setShareBusySlots: (...args) => callMcp("setShareBusySlots", args),
  clearBusySlots: (...args) => callMcp("clearBusySlots", args),
  listOAuthGrants: (...args) => callMcp("listOAuthGrants", args),
  revokeOAuthGrant: (...args) => callMcp("revokeOAuthGrant", args),
  revokeAllOAuthGrants: (...args) => callMcp("revokeAllOAuthGrants", args),
  onChange: (listener) => listen<McpState>(channels.mcpChanged, listener),
};

const bridge: CalBridge = {
  platform: process.platform,
  config: ipcRenderer.sendSync(channels.config),
  data,
  applyProposal: (proposal, options) =>
    ipcRenderer.invoke(channels.applyProposal, proposal, options),
  onHistoryRecord: (listener) => {
    const stop = listen<SerializedEntry>(channels.historyRecord, listener);
    void ipcRenderer
      .invoke(channels.historyRecordTake)
      .then((entries: readonly SerializedEntry[]) => {
        for (const entry of entries) listener(entry);
      });
    return stop;
  },
  onHistoryTurn: (listener) => listen<number>(channels.historyTurn, listener),
  takeHistoryTurn: (id) => ipcRenderer.invoke(channels.historyTurnTake, id),
  auth: {
    state: () => callAuth({ method: "state", args: [] }),
    signInWithGoogle: async () => {
      await ipcRenderer.invoke(channels.auth, { method: "signInWithGoogle", args: [] });
    },
    submitCode: (code) => callAuth({ method: "submitCode", args: [code] }),
    signOut: () => callAuth({ method: "signOut", args: [] }),
    onChange: (listener) => listen<AuthState>(channels.authChanged, listener),
    onError: (listener) => listen<string>(channels.authError, listener),
  },
  sync: {
    status: (): Promise<SyncStatus> => ipcRenderer.invoke(channels.syncStatus),
    onChange: (listener) => listen<SyncStatus>(channels.syncChanged, listener),
  },
  calendar,
  ai,
  meetings,
  mcp,
  joinMeeting: (url) => ipcRenderer.invoke(channels.joinMeeting, url),
  openInCalendar: (target) => ipcRenderer.invoke(channels.openInCalendar, target),
  onCommand: (listener) => listen<string>("cal:command", listener),
  setMenuKeys: (keys: MenuKeys | null) => ipcRenderer.invoke(channels.menuKeys, keys),
  updates: {
    state: () => ipcRenderer.invoke(channels.updateState),
    onChange: (listener) => listen<UpdateState>(channels.updateChanged, listener),
    check: () => ipcRenderer.invoke(channels.updateCheck),
    install: () => ipcRenderer.invoke(channels.updateInstall),
    dismiss: () => ipcRenderer.invoke(channels.updateDismiss),
  },
  setTheme: (theme: Theme) => ipcRenderer.invoke(channels.theme, theme),
  setBackground: (color) => ipcRenderer.invoke(channels.background, color),
  setDesk: (prefs) => ipcRenderer.invoke(channels.desk, prefs),
  setDockIcon: (icons) => ipcRenderer.invoke(channels.dockIcon, icons),
  onReveal: (listener) => {
    const stop = listen<RevealTarget>(channels.reveal, listener);
    void ipcRenderer
      .invoke(channels.revealTake)
      .then((target: RevealTarget | undefined) => target && listener(target));
    return stop;
  },
  onProposal: (listener) => {
    const stop = listen<string>(channels.proposal, listener);
    void ipcRenderer.invoke(channels.proposalTake).then((ids: readonly string[]) => {
      for (const id of ids) listener(id);
    });
    return stop;
  },
  onClosing: (listener) => {
    closing.add(listener);
    return () => {
      closing.delete(listener);
    };
  },
  setScale: (percent) => {
    webFrame.setZoomFactor(percent / 100);
    // Main moves the traffic lights to stay centred on the scaled top band.
    void ipcRenderer.invoke(channels.scale, percent);
  },
  onGlobalKeyTaken: (listener) => listen<string>(channels.globalKeyTaken, listener),
  openAtLogin: {
    get: () => ipcRenderer.invoke(channels.openAtLogin),
    set: (open) => ipcRenderer.invoke(channels.openAtLogin, open),
  },
  capture: {
    open: () => ipcRenderer.invoke(channels.captureOpen),
    hide: () => ipcRenderer.invoke(channels.captureHide),
    setSize: (width, height) => ipcRenderer.invoke(channels.captureSize, width, height),
    onReset: (listener) => listen<null>(channels.captureReset, () => listener()),
  },
};

contextBridge.exposeInMainWorld("cal", bridge);
