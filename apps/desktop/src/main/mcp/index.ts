import { existsSync } from "node:fs";
import type { McpServer } from "@cal/mcp-server";
import type { McpErrorInfo, McpPrefs, McpState } from "../../shared/mcp";
import { readJsonFile, writeJsonFile } from "../ai/files";
import type { AccountWatch } from "./account";
import type { BusySlots } from "./busySlots";
import { grantedScopes, savedPrefs, settle } from "./prefs";
import { createMcpSocket } from "./socket";

/*
 * Local MCP: whether it runs, and what the user lets assistants do with it. Off until turned
 * on in Settings > Connected apps, and none of it is synced.
 */

// A failure whose message is written for the user.
export class LocalMcpError extends Error {
  override name = "LocalMcpError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// For what a window asks on behalf of an account that is no longer signed in.
export const accountChanged = () =>
  new LocalMcpError("account_changed", "The account signed in to Cal has changed.");

// What goes to a window: never an internal message, which could name files.
export const toMcpErrorInfo = (error: unknown): McpErrorInfo =>
  error instanceof LocalMcpError
    ? { code: error.code, message: error.message }
    : { code: "failed", message: "Something went wrong with Local MCP. Try again." };

// What a window can ask for.
export interface McpCalls {
  state(): McpState;
  setPrefs(patch: Partial<McpPrefs>): Promise<McpState>;
  setShareBusySlots(enabled: boolean, accountId: string): Promise<McpState>;
  clearBusySlots(accountId: string): Promise<McpState>;
  installClaudeDesktop(): Promise<void>;
}

export interface LocalMcp extends McpCalls {
  start(): Promise<void>;
  stop(): void;
}

export interface LocalMcpOptions {
  // Where the socket and token go, and whether assistants look there without being told.
  dir: string;
  isDefaultDir: boolean;
  prefsFile: string;
  // The Convex deployment, whose site serves Remote MCP.
  convexUrl: string;
  // The stdio adapter, and the same for Claude Desktop.
  adapter: string;
  bundle: string;
  // Makes the server over Cal's data, for one request each. It is given the preferences as
  // they are at any time, and a signal that aborts when the request may do no more.
  server: (prefs: () => McpPrefs) => (signal: AbortSignal) => McpServer;
  accounts: AccountWatch;
  // Shares busy times with Remote MCP, for the accounts that want it (busySlots.ts).
  busySlots: (onChange: () => void) => BusySlots;
  // Opens a file in its app; resolves with what went wrong, or "".
  openPath: (path: string) => Promise<string>;
  onChange: (state: McpState) => void;
  onError?: (error: unknown) => void;
}

// `text` as one word for sh and zsh. Single quotes, since a "!" in double ones can't be escaped.
const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

export const claudeCodeCommand = (adapter: string, dir?: string) =>
  `claude mcp add cal ${dir ? `-e ${quoted(`CAL_MCP_DIR=${dir}`)} ` : ""}-- node ${quoted(adapter)}`;

// Where Remote MCP is on a Convex deployment, and how Claude Code adds it.
export function remoteEndpoint(convexUrl: string): McpState["remote"] {
  if (!/^https:\/\/[a-z0-9.-]+\.convex\.cloud$/.test(convexUrl)) return undefined;
  const url = `${convexUrl.replace(/\.convex\.cloud$/, ".convex.site")}/mcp`;
  return { url, command: `claude mcp add --transport http cal ${quoted(url)}` };
}

export function createLocalMcp(options: LocalMcpOptions): LocalMcp {
  const { dir, prefsFile, adapter, bundle, openPath, onChange, onError = () => {} } = options;
  const remote = remoteEndpoint(options.convexUrl);
  let prefs = savedPrefs(readJsonFile(prefsFile));
  let error: string | undefined;
  let closed = false;
  const failed = (reason: unknown) => {
    onError(reason);
    error = `Local MCP couldn't start. Check the "mcp" folder in Cal's data folder, then turn it off and on again.`;
  };
  const socket = createMcpSocket({
    dir,
    server: options.server(() => prefs),
    scopes: () => grantedScopes(prefs),
    onLost: (reason) => {
      failed(reason);
      onChange(state());
    },
    onError,
  });
  // Assistants connect again for the new account, with nothing left over from the last.
  options.accounts.onChange(socket.disconnect);

  const busySlots = options.busySlots(() => onChange(state()));

  const state = (): McpState => ({
    prefs,
    status: socket.running() ? "running" : prefs.enabled && error ? "error" : "stopped",
    ...(prefs.enabled && error && { error }),
    claudeCodeCommand: claudeCodeCommand(adapter, options.isDefaultDir ? undefined : dir),
    ...(remote && { remote }),
    ...busySlots.status(),
  });

  // Makes the server follow the preferences.
  async function follow() {
    if (closed || !prefs.enabled) {
      error = undefined;
      socket.stop();
      return;
    }
    if (socket.running()) return;
    try {
      await socket.start();
      error = undefined;
    } catch (reason) {
      // Turned off, or Cal quit, while it was starting.
      if (prefs.enabled && !closed) failed(reason);
    }
  }
  // One change at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>) => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };

  const setPrefs = (patch: Partial<McpPrefs>) =>
    inTurn(async () => {
      const next = settle({ ...prefs, ...patch });
      writeJsonFile(prefsFile, next);
      prefs = next;
      await follow();
      onChange(state());
      return state();
    });

  return {
    state,

    // At launch: starts if it was left on, else tidies up after a crash.
    start: () =>
      inTurn(async () => {
        try {
          if (!prefs.enabled) socket.tidy();
        } catch (reason) {
          onError(reason);
        }
        void busySlots.start();
        await follow();
        onChange(state());
      }),

    setPrefs,

    async setShareBusySlots(enabled, accountId) {
      // Not waited for: the switch turns whether or not the server can be reached.
      void busySlots.share(enabled, accountId);
      return state();
    },

    async clearBusySlots(accountId) {
      await busySlots.clear(accountId);
      return state();
    },

    async installClaudeDesktop() {
      if (!existsSync(bundle))
        throw new LocalMcpError(
          "bundle_missing",
          "Cal-Local.mcpb isn't there. In a development build, run `bun run build:mcpb` in apps/desktop first; otherwise reinstall Cal.",
        );
      if (await openPath(bundle))
        throw new LocalMcpError(
          "open_failed",
          "macOS couldn't open Cal's extension. Install Claude Desktop, then try again.",
        );
    },

    // For quitting: closes everything before it returns.
    stop() {
      closed = true;
      busySlots.stop();
      socket.stop();
    },
  };
}
