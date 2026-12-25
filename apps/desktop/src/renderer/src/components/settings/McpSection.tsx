import { useEffect, useState } from "react";
import type { McpPrefs, McpState } from "../../../../shared/mcp";
import type { Account } from "../../lib/account";
import { mcpErrorMessage } from "../../lib/mcp";
import { showToast } from "../../lib/toast";
import { Switch } from "../ui";
import { Disclosure, Group, Intro, Row, RowButton } from "./controls";
import { RemoteAssistants } from "./RemoteAssistants";

/*
 * Settings > Connected apps: lets apps on this Mac, such as Claude, use Cal over MCP
 * (main/mcp), and what they may reach. All of it is off until turned on here. Then the same
 * for apps elsewhere, over Remote MCP.
 */

// What main says of Local MCP, kept up to date; null until it has.
function useMcpState() {
  const [state, setState] = useState<McpState | null>(null);
  useEffect(() => {
    // A change is newer than the answer to `state()`, so it wins even if it comes first.
    let settled = false;
    const settle = (next: McpState) => {
      settled = true;
      setState(next);
    };
    const stop = window.cal.mcp.onChange(settle);
    window.cal.mcp.state().then(
      (next) => {
        if (!settled) settle(next);
      },
      (error: unknown) => {
        if (!settled) showToast(mcpErrorMessage(error));
      },
    );
    return () => {
      settled = true;
      stop();
    };
  }, []);
  return state;
}

// Each switch, with what has to be on for it to mean anything.
const ACCESS: readonly {
  key: Exclude<keyof McpPrefs, "enabled">;
  needs?: keyof McpPrefs;
  label: string;
  note: string;
}[] = [
  {
    key: "allowCalendarWrites",
    label: "Allow calendar event edits",
    note: "Apps can add, change and delete events in your calendars. ⌘Z in Cal doesn't undo these.",
  },
  {
    key: "allowMeetingSummaries",
    label: "Share meeting summaries",
    note: "The AI notes made from your recorded meetings",
  },
  {
    key: "allowMeetingTranscripts",
    needs: "allowMeetingSummaries",
    label: "Share raw meeting transcripts",
    note: "What was said, word for word. Cal keeps transcripts on this Mac and never syncs them, but an app sends what it reads to its own AI provider.",
  },
];

const STATUS: Record<McpState["status"], { label: string; dot: string }> = {
  running: { label: "Running", dot: "bg-success" },
  stopped: { label: "Stopped", dot: "bg-edge-strong" },
  error: { label: "Couldn't start", dot: "bg-danger" },
};

const LOCAL = "Let apps on this Mac use Cal";

export function McpSection({ account }: { account: Account }) {
  const state = useMcpState();
  if (!state) return null;
  const { prefs, status, error, claudeCodeCommand, remote } = state;
  // The new state arrives through `onChange`.
  const set = (patch: Partial<McpPrefs>) =>
    void window.cal.mcp
      .setPrefs(patch)
      .catch((reason: unknown) => showToast(mcpErrorMessage(reason)));
  // One left on shows even while nothing may connect, so it can be turned off before that
  // changes.
  const access = ACCESS.filter(
    ({ key, needs }) => prefs[key] || (prefs.enabled && (needs === undefined || prefs[needs])),
  );
  return (
    <>
      <Intro>Let apps like Claude and ChatGPT use Cal. This is separate from AI inside Cal.</Intro>
      <Group title="On this Mac">
        <Row
          label={LOCAL}
          note={
            error ??
            "Apps such as Claude can see your schedule, to-dos and habits, and change them. To-do and habit edits happen right away; larger schedules show a preview first. Hidden calendars are left out. Cal has to be open."
          }
        >
          <span role="status" className="flex items-center gap-1.5 text-small text-ink-2">
            <span className={`h-1.5 w-1.5 rounded-full ${STATUS[status].dot}`} />
            {STATUS[status].label}
          </span>
          <Switch checked={prefs.enabled} onChange={(enabled) => set({ enabled })} label={LOCAL} />
        </Row>
        <p className="border-grid border-t px-3 py-2 text-small text-ink-3">
          While this is on, any program running under your macOS login can read Cal's local token
          and connect. There is no list of approved apps. It works separately from Settings &gt; AI,
          including the switches there for event names and notes.
        </p>
        {(access.length > 0 || prefs.enabled) && (
          <div className="border-t border-grid">
            {!prefs.enabled && (
              <p className="px-3 pt-2 text-small text-ink-2">
                Still allowed, for when you turn this on again:
              </p>
            )}
            {access.map(({ key, label, note }) => (
              <Row key={key} label={label} note={note}>
                <Switch
                  checked={prefs[key]}
                  onChange={(value) => set({ [key]: value })}
                  label={label}
                />
              </Row>
            ))}
            {prefs.enabled && (
              <>
                <Row
                  label="Claude Desktop"
                  note="Opens Cal's extension in Claude, which asks to install it"
                >
                  <RowButton
                    onClick={() =>
                      void window.cal.mcp
                        .installClaudeDesktop()
                        .catch((reason: unknown) => showToast(mcpErrorMessage(reason)))
                    }
                  >
                    Install in Claude Desktop
                  </RowButton>
                </Row>
                <Row label="Claude Code" note="Paste the command into a terminal. Needs Node.js.">
                  <CopyButton text={claudeCodeCommand} label="Copy Claude Code command" />
                </Row>
              </>
            )}
          </div>
        )}
      </Group>
      {remote && (
        <Group title="Away from this Mac">
          <RemoteAssistants state={state} account={account}>
            <Disclosure label="Connect an app">
              <p className="border-b border-grid px-3 py-2 text-small text-ink-3">
                Works without this Mac, on what Cal syncs: to-dos, blocks, habits and synced meeting
                summaries, never transcripts. Of your calendars it sees at most when you're busy, if
                you share that, so some schedules come here for you to check first.
              </p>
              <Row label="Server address" note={remote.url}>
                <CopyButton text={remote.url} label="Copy address" />
              </Row>
              <Row
                label="Claude Code"
                note="Paste the command into a terminal, then sign in to Cal"
              >
                <CopyButton text={remote.command} label="Copy remote command" />
              </Row>
            </Disclosure>
          </RemoteAssistants>
        </Group>
      )}
    </>
  );
}

const COPIED_MS = 2000;

// Copies `text`, and says so in the button's own words for a moment.
function CopyButton({ text, label }: { text: string; label: string }) {
  // Counts copies, so another one starts the moment over.
  const [copies, setCopies] = useState(0);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (copies === 0) return;
    setCopied(true);
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copies]);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setCopies((count) => count + 1),
      () => showToast("Couldn't copy it. Try again."),
    );
  return (
    <>
      <RowButton onClick={() => void copy()}>{copied ? "Copied" : label}</RowButton>
      <span role="status" className="sr-only">
        {copied ? "Copied to the clipboard" : ""}
      </span>
    </>
  );
}
