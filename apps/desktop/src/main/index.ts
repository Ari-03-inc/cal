import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type ApplicableProposal, type ProposalOptions, storeSource } from "@cal/app-core";
import { FIXTURE_NOW, FixtureCalendar, seedFixture } from "@cal/fixtures";
import { createMcpServer } from "@cal/mcp-server";
import { LocalStore, Session } from "@cal/sync";
import {
  app,
  BrowserWindow,
  globalShortcut,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeImage,
  nativeTheme,
  shell,
  type WebContents,
} from "electron";
import {
  type AuthCall,
  CAPTURE_COMMAND,
  type CalendarCall,
  type CalendarTarget,
  channels,
  type DeskPrefs,
  type DockIcons,
  type MenuKeys,
  type RevealTarget,
  type Theme,
} from "../shared/api";
import type { McpState } from "../shared/mcp";
import { menuAccelerator } from "./accelerator";
import { createAiService } from "./ai";
import { chatGptOAuthAllowed } from "./ai/chatgptAuth";
import { claudeAgentAllowed, createClaudeAgent } from "./ai/claudeAgent";
import { fixtureCrypto, keychainCrypto } from "./ai/crypto";
import { registerAiIpc } from "./ai/ipc";
import { createAiStore } from "./ai/store";
import { createVault } from "./ai/vault";
import { createDesktopAuth } from "./auth";
import { CalAudio } from "./calaudio";
import { Calkit } from "./calkit";
import { createCapture } from "./capture";
import { dataHandler } from "./data";
import { openDatabase } from "./db";
import { createDesk } from "./desk";
import { createDockIcon } from "./dockIcon";
import { createLocalMcp } from "./mcp";
import { watchAccount } from "./mcp/account";
import { createLocalBackend } from "./mcp/backend";
import { type BusySlots, createBusySlots } from "./mcp/busySlots";
import { createFixtureGrants, createFixtureMcp } from "./mcp/fixture";
import { oauthGrants } from "./mcp/grants";
import { registerMcpIpc } from "./mcp/ipc";
import { createProposalLinks } from "./mcp/links";
import { proposalIn, remoteProposals } from "./mcp/remote";
import { createProposalStore } from "./mcp/store";
import { createHistoryTurns } from "./mcp/turns";
import { calendarUrl, createJoin } from "./meetings";
import { createFixtureAudio, seedFixtureMeeting } from "./meetings/fixture";
import { registerMeetingsIpc } from "./meetings/ipc";
import { createPublisher } from "./meetings/publisher";
import { createRecordingManager } from "./meetings/recording";
import { openMeetingStore } from "./meetings/store";
import { createSummarizer } from "./meetings/summarizer";
import { createTranscription } from "./meetings/transcription";
import { createFixtureTranscription } from "./meetings/transcription/fixture";
import { applyFromWindow } from "./proposals";
import { SCHEME } from "./scheme";
import { encryptedFile } from "./session";
import { createUpdates } from "./updater";

// The dev deployment's public client URL; a build can point elsewhere with MAIN_VITE_CONVEX_URL.
const CONVEX_URL =
  import.meta.env.MAIN_VITE_CONVEX_URL ?? "https://charming-dachshund-581.convex.cloud";

// Fixture mode (CAL_FIXTURE=1) starts from the same seeded data and clock every launch,
// offline, for screenshots and design review. Each launch gets its own throwaway data
// directory in the system temp folder, emptied on quit, so several can run side by side.
const fixture = process.env.CAL_FIXTURE === "1";

// A second data directory (CAL_PROFILE=b) runs another "device" side by side for testing sync.
const profile = process.env.CAL_PROFILE;
if (fixture) app.setPath("userData", mkdtempSync(join(tmpdir(), "cal-fixture-")));
else if (profile) app.setPath("userData", `${app.getPath("userData")}-${profile}`);

const dataDir = app.getPath("userData");
mkdirSync(dataDir, { recursive: true });
// One Cal at a time per data directory: a second would take this one's recording for one a
// crash left behind, and its running jobs for interrupted ones. The lock goes by `userData`,
// so profiles and fixture launches each have their own. Leaves at once, before any database
// opens; the Cal already running comes to the front instead.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => {
  // Before then the first window is on its way anyway.
  if (app.isReady()) revealMain();
});

const launchedAt = Date.now();
// The app's current instant: in fixture mode, the fixture's clock running from launch.
const now = () => Date.now() + (fixture ? FIXTURE_NOW.getTime() - launchedAt : 0);
const database = openDatabase(join(dataDir, "cal.sqlite"));
const store = new LocalStore(database, { now });
if (fixture) seedFixture(store);
const data = storeSource(store);
const calkit = new Calkit(
  app.isPackaged
    ? join(process.resourcesPath, "calkit")
    : join(app.getAppPath(), "native/calkit/.build/release/calkit"),
);
const calendar = fixture ? new FixtureCalendar() : calkit;
// Recorded meetings: a database and a folder of audio of their own, never synced. (A summary
// the user sends to their other devices is a copy, in the synced database.)
const recordingsDir = join(dataDir, "recordings");
const meetingStore = openMeetingStore(join(dataDir, "meetings.sqlite"), now);
if (fixture) seedFixtureMeeting(meetingStore);

// Sends `channel` to every open window.
const broadcast = (channel: string, payload: unknown) => {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, payload);
};

// Undo steps of changes made outside the main window (the capture panel, an assistant).
const historyTurns = createHistoryTurns<WebContents>({
  windows: () => mainWindows().map((window) => window.webContents),
  send: (contents, channel, payload) => contents.send(channel, payload),
});

// Links to assistants' proposals, for the main window once it listens.
const proposalLinks = createProposalLinks<WebContents>({
  windows: () => mainWindows().map((window) => window.webContents),
  send: (contents, channel, payload) => contents.send(channel, payload),
});

// Google sign-in through Better Auth on the deployment's site URL (research/11).
const auth = createDesktopAuth(
  CONVEX_URL.replace(".convex.cloud", ".convex.site"),
  join(dataDir, "auth.json"),
);
// Busy times shared with Remote MCP. Made with Local MCP below, and never in a fixture launch.
let busySlots: BusySlots | undefined;
const session = new Session(
  CONVEX_URL,
  store,
  encryptedFile(join(dataDir, "session.bin")),
  auth.adapter,
  {
    auth: (state) => {
      // Undo steps belong to the account that made them.
      historyTurns.clear();
      broadcast(channels.authChanged, state);
      busySlots?.changed();
    },
    sync: (status) => {
      broadcast(channels.syncChanged, status);
      busySlots?.connection(status.connected && !status.needsSignIn);
    },
  },
);

// AI, off until an account is connected in Settings. Its keys and settings stay on this device.
const ai = createAiService({
  vault: createVault(join(dataDir, "ai-vault.json"), fixture ? fixtureCrypto : keychainCrypto),
  store: createAiStore(join(dataDir, "ai-state.json")),
  onChange: (state) => {
    broadcast(channels.aiChanged, state);
    // A key that transcribes too may have come or gone.
    transcription.aiChanged();
  },
  // A fixture launch is offline.
  ...(fixture && { fetch: () => Promise.reject(new Error("Offline")) }),
  openExternal: (url) => openOutside(url),
  claude: createClaudeAgent({ enabled: claudeAgentAllowed(app.isPackaged) }),
  chatGptOAuth: chatGptOAuthAllowed(app.isPackaged),
});

const calaudio = new CalAudio(
  app.isPackaged
    ? join(process.resourcesPath, "calaudio")
    : join(app.getAppPath(), "native/calaudio/.build/release/calaudio"),
  recordingsDir,
);
// Turns finished recordings into transcripts, on this Mac unless the user chooses otherwise.
const transcription = fixture
  ? createFixtureTranscription((state) => broadcast(channels.transcriptionChanged, state))
  : createTranscription({
      audio: calaudio,
      store: meetingStore,
      recordingsDir,
      dataDir,
      prefsFile: join(dataDir, "transcription-prefs.json"),
      vault: createVault(join(dataDir, "stt-vault.json"), keychainCrypto),
      ai,
      engines: {
        transcribeCpp: app.isPackaged
          ? join(process.resourcesPath, "transcribe-cli")
          : join(app.getAppPath(), "native/transcribe-cpp/.build/transcribe-cli"),
      },
      now,
      onChange: (state) => broadcast(channels.transcriptionChanged, state),
      onStored: () => meetings.changed(),
      onTranscribed: (meetingId) => summarizer.transcribed(meetingId),
    });
// Turns transcripts into notes with the user's AI model, when asked.
const summarizer = createSummarizer({
  store: meetingStore,
  ai,
  settingsFile: join(dataDir, "meeting-notes.json"),
  now,
  onChange: (state) => broadcast(channels.meetingNotesChanged, state),
  onStored: () => meetings.changed(),
});
// Sends summaries to the user's other devices, and takes them back.
const publisher = createPublisher({
  store: meetingStore,
  synced: store,
  account: () => {
    const state = session.state();
    return state.status === "signedIn" && !session.status().needsSignIn ? state.userId : undefined;
  },
  notes: summarizer.current,
  onStored: () => meetings.changed(),
});

const meetings = createRecordingManager({
  audio: fixture ? createFixtureAudio() : calaudio,
  store: meetingStore,
  recordingsDir,
  prefsFile: join(dataDir, "meetings-prefs.json"),
  now,
  onChange: (state) => {
    broadcast(channels.meetingsChanged, state);
    desk.recordingChanged();
  },
  onLevels: (levels) => {
    for (const window of mainWindows()) window.webContents.send(channels.meetingsLevels, levels);
  },
  openMicSettings: () =>
    void openOutside("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"),
  transcriptionModel: transcription.selectedModelId,
  modelAtEnd: transcription.modelAtEnd,
  onRecorded: transcription.wake,
  onDelete: (meetingId) => {
    transcription.forget(meetingId);
    summarizer.forget(meetingId);
  },
  onDeleted: () => {
    summarizer.deleted();
    publisher.flush();
  },
  syncedAs: () => store.user,
});

// Finishes Google sign-in from the callback link or a pasted code.
async function completeSignIn(linkOrCode: string) {
  await auth.complete(linkOrCode);
  return session.signedIn();
}

// The browser hands sign-in back as dev.aritra.cal://auth/callback#token=…, and an assistant
// using Remote MCP links to a change it proposed as dev.aritra.cal://proposal/<id>. Registered
// before `ready` so a link that launches the app isn't missed (works in packaged builds).
app.setAsDefaultProtocolClient(SCHEME);
app.on("open-url", (event, url) => {
  const proposal = proposalIn(url);
  if (proposal) {
    event.preventDefault();
    proposalLinks.open(proposal);
    // Before then the first window is on its way anyway.
    if (app.isReady()) revealMain();
    return;
  }
  if (!url.startsWith(`${SCHEME}://auth/callback`)) return;
  event.preventDefault();
  completeSignIn(url).catch((error: unknown) =>
    broadcast(channels.authError, error instanceof Error ? error.message : String(error)),
  );
});

data.subscribe((tables) => broadcast(channels.dataChanged, tables));
calendar.onChange(() => {
  broadcast(channels.calendarChanged, null);
  busySlots?.changed();
});

// Fixture launches record what they would open, for the scripts to read.
const opened: string[] = [];
if (fixture) Object.assign(globalThis, { calOpened: opened });
const openOutside = async (url: string) => {
  if (fixture) opened.push(url);
  else await shell.openExternal(url);
};
const joinMeeting = createJoin({
  handlerFor: (url) => app.getApplicationNameForProtocol(url),
  open: openOutside,
});

const rendererFile = join(import.meta.dirname, "../renderer/index.html");

// Whether `url` is Cal's own window content, the only page allowed to use the bridge.
function isAppUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const dev = process.env.ELECTRON_RENDERER_URL;
  if (dev) return parsed.origin === new URL(dev).origin;
  // The built page itself; only its query and hash may differ.
  return (
    `${parsed.protocol}//${parsed.host}${parsed.pathname}` === pathToFileURL(rendererFile).href
  );
}

// Registers an IPC handler that refuses calls from any page other than Cal's own.
function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => R) {
  handleFrom(channel, (_event, ...args: A) => fn(...args));
}

// `handle` for handlers that need to know which window called.
function handleFrom<A extends unknown[], R>(
  channel: string,
  fn: (event: IpcMainInvokeEvent, ...args: A) => R,
) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isAppUrl(event.senderFrame?.url ?? "")) throw new Error("Untrusted sender");
    return fn(event, ...(args as A));
  });
}

// Read synchronously by the preload script before the window's code runs.
ipcMain.on(channels.config, (event) => {
  event.returnValue = isAppUrl(event.senderFrame?.url ?? "")
    ? { fixture, now: fixture ? FIXTURE_NOW.getTime() : undefined, version: app.getVersion() }
    : null;
});

handle(channels.data, dataHandler(data));

handleFrom(
  channels.applyProposal,
  (event, proposal: ApplicableProposal, options?: ProposalOptions) =>
    applyFromWindow(store, proposal, options, {
      fromCapture: capture?.owns(event.sender) ?? false,
      record: historyTurns.record,
    }),
);

handleFrom(channels.historyRecordTake, ({ sender }) => historyTurns.claim(sender));
handleFrom(channels.historyTurnTake, ({ sender }, id: number) => historyTurns.take(sender, id));

handle(channels.auth, (call: AuthCall) => {
  switch (call.method) {
    case "state":
      return session.state();
    case "signInWithGoogle":
      return auth.start();
    case "submitCode":
      return completeSignIn(...call.args);
    case "signOut":
      return session.signOut();
  }
});

handle(channels.syncStatus, () => session.status());

// A write from one window (the capture panel, say) tells the others to reload events;
// the writer refreshes itself, and fixture calendars never report changes on their own.
async function written<T>(event: IpcMainInvokeEvent, write: Promise<T>) {
  const result = await write;
  calendarWritten(event.sender);
  return result;
}
function calendarWritten(writer?: WebContents) {
  desk.changed();
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.webContents !== writer) window.webContents.send(channels.calendarChanged);
  }
}

handleFrom(channels.calendar, (event, call: CalendarCall) => {
  switch (call.method) {
    case "access":
      return calendar.access();
    case "requestAccess":
      return calendar.requestAccess();
    case "calendars":
      return calendar.calendars();
    case "events":
      return calendar.events(...call.args);
    case "createEvent":
      return written(event, calendar.createEvent(...call.args));
    case "updateEvent":
      return written(event, calendar.updateEvent(...call.args));
    case "deleteEvent":
      return written(event, calendar.deleteEvent(...call.args));
  }
});

registerAiIpc(handleFrom, ai);
registerMeetingsIpc(handleFrom, meetings, transcription, summarizer, publisher);

// AI assistants on this Mac, off until turned on in Settings. Their stdio adapter and Claude
// Desktop's bundle are built by scripts/build-mcpb.ts.
const mcpFiles = app.isPackaged
  ? join(process.resourcesPath, "mcp")
  : join(app.getAppPath(), "out/mcp");
const mcpChanged = (state: McpState) => broadcast(channels.mcpChanged, state);
const accounts = watchAccount(store);
const mcp = fixture
  ? createFixtureMcp(mcpChanged, (file) => opened.push(file))
  : createLocalMcp({
      dir: join(dataDir, "mcp"),
      // Where the adapter looks unless it is told otherwise (src/mcp/stdio.ts).
      isDefaultDir: dataDir === join(app.getPath("appData"), "Cal"),
      prefsFile: join(dataDir, "mcp-prefs.json"),
      convexUrl: CONVEX_URL,
      adapter: join(mcpFiles, "cal-mcp.mjs"),
      bundle: join(mcpFiles, "Cal-Local.mcpb"),
      accounts,
      busySlots: (onChange) => {
        busySlots = createBusySlots(
          {
            session,
            calendar,
            desk: () => deskPrefs,
            now,
            file: join(dataDir, "mcp-busy-slots.json"),
            onError: (error) => console.error("Sharing busy times:", error),
          },
          onChange,
        );
        return busySlots;
      },
      server: (prefs) => {
        const backendFor = createLocalBackend({
          store,
          accounts,
          proposals: createProposalStore(database, store, now),
          calendar,
          meetings: meetingStore,
          prefs,
          desk: () => deskPrefs,
          now,
          commitInTurn: historyTurns.inTurn,
          onCalendarWrite: calendarWritten,
        });
        return (signal) =>
          createMcpServer({
            backend: backendFor(signal),
            version: app.getVersion(),
            now: () => new Date(now()),
            onError: (error) => console.error("Local MCP:", error),
          });
      },
      openPath: (path) => shell.openPath(path),
      onChange: mcpChanged,
      onError: (error) => console.error("Local MCP:", error),
    });
registerMcpIpc(
  handleFrom,
  mcp,
  remoteProposals({ session, store }),
  fixture ? createFixtureGrants() : oauthGrants(session),
);

handle(channels.openInCalendar, (target: CalendarTarget) => openOutside(calendarUrl(target)));

handle(channels.joinMeeting, (url: string) => joinMeeting(url));

// The window's theme setting. Electron re-evaluates `prefers-color-scheme` from this.
handle(channels.theme, (theme: Theme) => {
  nativeTheme.themeSource = theme;
});

// The theme's canvas behind the page, so a resize shows it rather than another color.
handleFrom(channels.background, (event, color: string) => {
  if (!/^#[0-9a-f]{6}$/.test(color)) return;
  BrowserWindow.fromWebContents(event.sender)?.setBackgroundColor(color);
});

// The menu bar item and notifications, from the settings the main window reports.
const desk = createDesk({
  data,
  calendar,
  now: () => new Date(now()),
  join: joinMeeting,
  reveal: (day, eventId) => reveal({ day, eventId }),
  joinAndTranscribe: (day, eventId) => reveal({ day, eventId, record: true }),
  recording: {
    state: () => meetings.state().recording,
    run: (action) => {
      switch (action) {
        case "pause":
          return meetings.pause();
        case "resume":
          return meetings.resume();
        case "mute":
          return meetings.setMicMuted(true);
        case "unmute":
          return meetings.setMicMuted(false);
        case "stop":
          return meetings.stop();
        case "keep":
          return meetings.continuePastEnd();
        case "show":
          return reveal({ recording: true });
      }
    },
  },
  quickEntry: () => capture?.show(),
  file: join(dataDir, "desk.json"),
  // CAL_DESK=1 shows the real menu bar item in a fixture launch.
  quiet: fixture && process.env.CAL_DESK !== "1",
});
if (fixture) Object.assign(globalThis, { calDesk: desk });

// As the main window last reported them. Until it has, nobody knows which calendars are hidden.
let deskPrefs: DeskPrefs | undefined;
handle(channels.desk, (prefs: DeskPrefs) => {
  deskPrefs = prefs;
  desk.setPrefs(prefs);
  busySlots?.changed();
});

// The swap happens here, not in the page: a hidden window may not hear of a theme change.
const dockIcon = createDockIcon({
  theme: nativeTheme,
  decode: (dataUrl) => nativeImage.createFromDataURL(dataUrl),
  show: (icon) => app.dock?.setIcon(icon),
});
handle(channels.dockIcon, (icons: DockIcons) => {
  if (!fixture) dockIcon.set(icons);
});

// A reveal asked for while no window was listening; the next window takes it.
let pendingReveal: RevealTarget | undefined;

// Brings up the main window on what was asked for. A window still loading asks for it once it's ready.
function reveal(target: RevealTarget) {
  const open = mainWindows()[0];
  const listening = open !== undefined && !open.webContents.isLoading();
  if (!listening) pendingReveal = target;
  revealMain();
  if (listening) open.webContents.send(channels.reveal, target);
}

handleFrom(channels.revealTake, (event) => {
  if (capture?.owns(event.sender)) return undefined;
  const target = pendingReveal;
  pendingReveal = undefined;
  return target;
});

handleFrom(channels.proposalTake, ({ sender }) =>
  capture?.owns(sender) ? [] : proposalLinks.take(sender),
);

// Interface size: the window zooms itself (preload); main keeps the traffic lights
// centred on its top band, 52px tall at 100%, as `trafficLightPosition` does at launch.
handleFrom(channels.scale, (event, percent: number) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || capture?.owns(event.sender)) return;
  if (typeof percent !== "number" || !(percent >= 50 && percent <= 300)) return;
  window.setWindowButtonPosition({ x: 16, y: Math.round(26 * (percent / 100) - 8) });
});

// Open at login: reads macOS's Login Items, and with `open` changes it first. A
// development build would register the bare Electron binary, so only the installed app
// can be a login item.
handle(channels.openAtLogin, (open?: boolean) => {
  if (!app.isPackaged || fixture) return false;
  if (typeof open === "boolean") app.setLoginItemSettings({ openAtLogin: open });
  return app.getLoginItemSettings().openAtLogin;
});

// Quick Entry from any app; made once the app is ready (see createCapture).
let capture: ReturnType<typeof createCapture> | undefined;

handle(channels.captureOpen, () => capture?.show());
handle(channels.captureHide, () => capture?.hide());
handle(channels.aiSettings, () => {
  capture?.hide();
  reveal({ settings: "ai" });
});
handleFrom(channels.captureSize, (event, width: number, height: number) => {
  if (capture?.owns(event.sender)) capture.setSize(width, height);
});

// Registers the capture command's keys system-wide. Fixture launches leave the key to
// the real app; scripts open the panel through `calCapture` instead.
function bindCaptureKey(keys: readonly string[] | null, reporter?: WebContents) {
  if (fixture || !capture) return;
  const taken = capture.bind(keys);
  if (taken) reporter?.send(channels.globalKeyTaken, taken);
}

// How long a closing window may take to save before it's closed anyway.
const CLOSE_WAIT_MS = 1500;
// Set once the app has been asked to quit, so a window that held its close resumes the quit.
let quitting = false;
// Set while windows close for an update's install (closeForUpdate). A held close then
// finishes by closing its own window rather than asking for an ordinary quit, which
// would skip the install, and nothing may open a new window.
let installingUpdate = false;
// Set while closeForUpdate waits on the windows. An ordinary quit then would stop sync
// while the windows are mid-save, and the app might yet carry on if the install fails.
let closingForUpdate = false;
// How long the windows get to close for an update before it's called off.
const UPDATE_CLOSE_MS = 10_000;

/**
 * Makes `window` wait before closing: it's told it is closing, and closes once it
 * answers that what was open in it (a to-do card's text) has been saved. A page that
 * doesn't answer in time, or has crashed, is closed anyway. A close another handler has
 * already turned down (the capture panel hides instead) is left alone.
 */
function holdClose(window: BrowserWindow) {
  let state: "open" | "waiting" | "ready" = "open";
  window.on("close", (event) => {
    if (state === "open" && event.defaultPrevented) return;
    if (state === "ready" || window.webContents.isCrashed()) return;
    event.preventDefault();
    if (state === "waiting") return;
    state = "waiting";
    const proceed = () => {
      if (state === "ready") return;
      state = "ready";
      clearTimeout(timer);
      ipcMain.off(channels.closeReady, onReady);
      if (quitting && !installingUpdate) app.quit();
      else window.close();
    };
    const onReady = (reply: IpcMainEvent) => {
      if (reply.sender === window.webContents) proceed();
    };
    const timer = setTimeout(proceed, CLOSE_WAIT_MS);
    ipcMain.on(channels.closeReady, onReady);
    window.webContents.send(channels.closing);
  });
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 760,
    minHeight: 520,
    show: false,
    titleBarStyle: "hiddenInset",
    // The lights' centre must sit on y = 26, the middle of the renderer's 52px top band,
    // with the pane toggles and the toolbar. Electron centres the 16px buttons in a
    // container 16 + 2·y tall, so y = 18 puts them there.
    trafficLightPosition: { x: 16, y: 18 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1b1a" : "#fbfaf9",
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      sandbox: true,
      contextIsolation: true,
    },
  });
  window.once("ready-to-show", () => window.show());
  holdClose(window);
  // Its undo history goes with the page, and so does what it listens for.
  const { webContents } = window;
  const pageGone = () => {
    historyTurns.gone(webContents);
    proposalLinks.gone(webContents);
  };
  webContents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) pageGone();
  });
  webContents.on("render-process-gone", pageGone);
  webContents.on("destroyed", pageGone);
  // The window only ever shows Cal; web links open in the browser instead.
  const openLink = (url: string) => {
    if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
  };
  window.webContents.setWindowOpenHandler(({ url }) => {
    openLink(url);
    return { action: "deny" };
  });
  const stayInApp = (details: { url: string; preventDefault(): void }) => {
    if (isAppUrl(details.url)) return;
    details.preventDefault();
    openLink(details.url);
  };
  window.webContents.on("will-navigate", stayInApp);
  window.webContents.on("will-redirect", stayInApp);
  loadRenderer(window);
  return window;
}

// Loads the window's page; `surface` picks another root (the capture panel's).
function loadRenderer(window: BrowserWindow, surface?: string) {
  const dev = process.env.ELECTRON_RENDERER_URL;
  if (dev) void window.loadURL(surface ? `${dev}?surface=${surface}` : dev);
  else void window.loadFile(rendererFile, surface ? { query: { surface } } : undefined);
}

// Every window but the capture panel.
const mainWindows = () =>
  BrowserWindow.getAllWindows().filter((window) => !capture?.owns(window.webContents));

// The keys in effect for each command, as the window last reported them. A command the
// report leaves out (one its view isn't showing) has no menu shortcut until it's back.
let menuKeys = new Map<string, readonly string[]>();

// A null report means the window is recording a shortcut: until its next report every
// menu shortcut is ignored, Close and Quit included, so the keys pressed run nothing.
// The global Quick Entry key is paused the same way.
handleFrom(channels.menuKeys, (event, keys: MenuKeys | null) => {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.setIgnoreMenuShortcuts(keys === null);
  }
  if (keys === null) {
    bindCaptureKey(null);
    return;
  }
  menuKeys = new Map(
    Object.entries(keys).filter(
      ([, list]) => Array.isArray(list) && list.every((each) => typeof each === "string"),
    ),
  );
  bindCaptureKey(menuKeys.get(CAPTURE_COMMAND) ?? [], event.sender);
  buildMenu();
});

// Brings up the main window, making one if every window was closed.
function revealMain() {
  // An update's shutdown closes every window; a new one would hold it up.
  if (installingUpdate) return;
  const window = mainWindows()[0] ?? createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/**
 * Closes every window for an update's install. Each saves first (holdClose), and none
 * can open meanwhile (revealMain, the Dock, Quick Entry). Resolves a turn after the
 * last `closed`, once Electron has dropped it from its window list, so quitAndInstall
 * finds the list empty. Rejects if a window is still open after UPDATE_CLOSE_MS.
 */
function closeForUpdate() {
  installingUpdate = true;
  closingForUpdate = true;
  const open = BrowserWindow.getAllWindows();
  return new Promise<void>((resolve, reject) => {
    let left = open.length;
    const done = (error?: unknown) => {
      clearTimeout(timer);
      closingForUpdate = false;
      for (const window of open) if (!window.isDestroyed()) window.off("closed", onClosed);
      if (error) reject(error);
      else resolve();
    };
    const onClosed = () => {
      left--;
      if (left === 0) setImmediate(done);
    };
    const timer = setTimeout(
      () => done(new Error("A window didn't close for the update.")),
      UPDATE_CLOSE_MS,
    );
    if (left === 0) return done();
    for (const window of open) {
      window.once("closed", onClosed);
      try {
        window.close();
      } catch {
        // That window stays open, so the deadline reports it, after the others' closes
        // under way have finished and the failure can show in a fresh window.
      }
    }
  });
}

// The transcription first: it works through the recorder's helper too.
const closeRecorder = () =>
  transcription
    .dispose()
    .then(meetings.dispose)
    .catch((error: unknown) => console.error("Closing the recorder:", error));

const updates = createUpdates({
  publish: (state) => broadcast(channels.updateChanged, state),
  reveal: revealMain,
  // The install's own quit can't be held up (will-quit), so the recorder is closed first,
  // saving any recording. One that can't be saved in time is finished by the helper.
  closeWindows: async () => {
    // Set already here: nothing may open a window or quit while the recording is saved.
    installingUpdate = true;
    closingForUpdate = true;
    await closeRecorder();
    // The install failed meanwhile, and Cal carries on with its windows.
    if (!installingUpdate) {
      closingForUpdate = false;
      return;
    }
    await closeForUpdate();
  },
  installFailed: () => {
    installingUpdate = false;
    meetings
      .reopen()
      .then(transcription.start)
      .catch((error: unknown) => console.error("Reopening the recorder:", error));
    // Every window closed for the install; bring one back to say what went wrong.
    revealMain();
  },
});
handle(channels.updateState, () => updates.state());
handle(channels.updateCheck, () => updates.check());
handle(channels.updateInstall, () => updates.install());
handle(channels.updateDismiss, () => updates.dismiss());

// Menu items that run a window command (see the renderer's command registry), with the
// command's first ⌘ or ⌃ binding as the accelerator.
const command = (label: string, id: string): MenuItemConstructorOptions => ({
  label,
  accelerator: menuAccelerator(menuKeys.get(id) ?? []),
  click: (_item, window) => {
    if (window instanceof BrowserWindow) window.webContents.send("cal:command", id);
  },
});

function buildMenu() {
  const template: MenuItemConstructorOptions[] = [
    {
      role: "appMenu",
      submenu: [
        { role: "about" },
        { label: "Check for Updates…", click: () => void updates.check() },
        { type: "separator" },
        command("Settings…", "settings.open"),
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        command("New To-Do", "task.new"),
        command("Quick Entry", "task.quickEntry"),
        command("Quick Entry from Any App", CAPTURE_COMMAND),
        command("Join Call", "event.join"),
        { type: "separator" },
        command("Join & Transcribe", "meeting.join"),
        command("Start Recording…", "meeting.record"),
        command("Stop Recording", "meeting.stop"),
        command("Meeting Notes", "meeting.notes"),
        { type: "separator" },
        command("New Project", "project.new"),
        command("New Area", "area.new"),
        command("New Habit…", "habit.new"),
        { type: "separator" },
        { role: "close" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        command("Undo", "edit.undo"),
        command("Redo", "edit.redo"),
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        command("Command Menu", "palette.open"),
        command("Toggle Sidebar", "view.sidebar"),
        command("Toggle To-Do List", "view.tasks"),
        { type: "separator" },
        command("Zoom Hours In", "grid.zoomIn"),
        command("Zoom Hours Out", "grid.zoomOut"),
        command("Default Hour Height", "grid.zoomReset"),
        { type: "separator" },
        command("Travel to Time Zone…", "zone.travel"),
        command("Add Time Zone…", "zone.add"),
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        command("Welcome to Cal", "help.welcome"),
        command("Keyboard Shortcuts", "help.shortcuts"),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  // Before anything waiting is uploaded.
  publisher.flush();
  if (!fixture) session.init();
  // Recordings a crash or power cut left open.
  meetings
    .recoverOrphaned()
    .catch((error: unknown) => console.error("Recovering recordings:", error));
  transcription.start();
  summarizer.start();
  void mcp.start();
  buildMenu();
  const window = createWindow();
  capture = createCapture({
    load: (panel) => loadRenderer(panel, "capture"),
    preload: join(import.meta.dirname, "../preload/index.cjs"),
    quitting: () => quitting || installingUpdate,
    // A quit waits for the panel's save under way, as it does for the main window's.
    hold: holdClose,
  });
  // Ready before the first press. Fixture launches make it only when a script opens it
  // (`calCapture`), so the scripts' window 0 stays the main window.
  if (fixture) Object.assign(globalThis, { calCapture: capture });
  else window.once("ready-to-show", () => capture?.warm());
  updates.start();
  // Model lists over 6 hours old. Does nothing while AI is off.
  ai.refreshModels().catch((error: unknown) => console.error("AI models:", error));
  app.on("activate", () => {
    if (mainWindows().length === 0 && !installingUpdate) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// A window that is still saving cancels the quit and asks again when it's done, so this
// runs twice then; the helpers stop once.
app.on("before-quit", (event) => {
  // The update's own quit comes once the windows have closed.
  if (closingForUpdate) {
    event.preventDefault();
    return;
  }
  if (quitting) return;
  quitting = true;
  desk.stop();
  mcp.stop();
  // Before the AI service: jobs under way go back in the queue instead of failing.
  void transcription.dispose();
  void summarizer.dispose();
  ai.dispose();
  void session.close();
});

// Every window has closed, so their saves are done: an event written just before ⌘Q
// still has calkit to reach EventKit through. The quit waits, for seconds at most, while a
// recording is saved, and is asked for again after. An update's quit never waits: calling
// it off would call off the install, and closeWindows has closed the recorder already.
let recorderClosed = false;
app.on("will-quit", (event) => {
  globalShortcut.unregisterAll();
  calkit.stop();
  if (installingUpdate || recorderClosed) return;
  if (!meetings.needsClosing() && !transcription.running()) return;
  event.preventDefault();
  void closeRecorder().finally(() => {
    recorderClosed = true;
    // A turn later: Electron ignores a quit asked for while it is still calling off this one.
    setImmediate(() => app.quit());
  });
});

app.on("quit", () => {
  if (fixture) rmSync(dataDir, { recursive: true, force: true });
});
