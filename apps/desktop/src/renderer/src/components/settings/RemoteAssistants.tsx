import { useCallback, useEffect, useRef, useState } from "react";
import type { McpState, RemoteGrant } from "../../../../shared/mcp";
import { type Account, mustSignIn } from "../../lib/account";
import { mcpErrorMessage } from "../../lib/mcp";
import { showToast } from "../../lib/toast";
import { toggleOverlay } from "../../lib/ui";
import { Switch } from "../ui";
import { ConfirmButton, Row, RowButton } from "./controls";

/*
 * What Remote MCP may know of this Mac's calendars, and the assistants that are connected to
 * it. Both are the account's, so they need someone signed in.
 */

const SHARE = "Share busy times with Remote MCP";

export function RemoteAssistants({
  state: { shareBusySlots, clearingBusySlots, busySlotsError },
  account,
}: {
  state: McpState;
  account: Account;
}) {
  const signIn = mustSignIn(account);
  // Each call names the account on screen, in case another has signed in since.
  const userId = account.auth.status === "signedIn" ? account.auth.userId : undefined;
  // The new state arrives through `onChange`.
  const run = (work: Promise<McpState>) =>
    void work.catch((error: unknown) => showToast(mcpErrorMessage(error)));
  return (
    <>
      <Row
        label={SHARE}
        note={
          signIn
            ? "Sign in to share busy times"
            : "Uploads only the start and end times of busy events in your visible calendars, for the past 24 hours and next 30 days. All-day, declined and free events are left out, and so are hidden calendars and those you treat as free. Never titles, notes, attendees or calendar names. Turning this off deletes the uploaded times right away."
        }
      >
        {signIn && <RowButton onClick={() => toggleOverlay("signIn")}>Sign in…</RowButton>}
        <Switch
          checked={shareBusySlots}
          // Turning it off never has to wait for a sign-in.
          disabled={userId === undefined || (signIn && !shareBusySlots)}
          onChange={(value) => userId && run(window.cal.mcp.setShareBusySlots(value, userId))}
          label={SHARE}
        />
      </Row>
      {busySlotsError && (
        <p role="alert" className="px-3 pb-2 text-small text-danger">
          {busySlotsError}
        </p>
      )}
      {(userId || clearingBusySlots) && (
        <Row
          label="Uploaded busy times"
          note={
            clearingBusySlots
              ? "Not all deleted yet. Cal deletes them as soon as it is online and signed in to the account that shared them."
              : "Clearing them deletes those from all your Macs, whether or not this one shares, and turns sharing off here"
          }
        >
          {userId && (
            <RowButton
              label="Clear uploaded busy times now"
              onClick={() => run(window.cal.mcp.clearBusySlots(userId))}
            >
              Clear now
            </RowButton>
          )}
        </Row>
      )}
      {!signIn && userId && (
        // One account's list never shows for another.
        <Connected key={userId} userId={userId} />
      )}
    </>
  );
}

function Connected({ userId }: { userId: string }) {
  const [grants, setGrants] = useState<readonly RemoteGrant[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(true);
  // Goes up with each request, and when this goes away: only the latest may change what shows.
  const seq = useRef(0);
  const run = useCallback(
    async (work?: () => Promise<unknown>) => {
      const request = ++seq.current;
      const isLatest = () => seq.current === request;
      setBusy(true);
      try {
        await work?.();
      } catch (reason) {
        showToast(mcpErrorMessage(reason));
      }
      if (!isLatest()) return;
      try {
        const found = await window.cal.mcp.listOAuthGrants(userId);
        if (!isLatest()) return;
        setGrants(found);
        setError(undefined);
      } catch (reason) {
        if (!isLatest()) return;
        setError(mcpErrorMessage(reason));
      }
      setBusy(false);
    },
    [userId],
  );
  useEffect(() => {
    void run();
    return () => {
      seq.current++;
    };
  }, [run]);

  return (
    <>
      <Row
        label="Connected remote assistants"
        note={
          error ??
          (grants?.length === 0
            ? "None are connected"
            : "A disconnected assistant can't renew its access. What it already has runs out within 15 minutes.")
        }
      >
        <RowButton disabled={busy} label="Refresh connected assistants" onClick={() => void run()}>
          Refresh
        </RowButton>
        {grants && grants.length >= 2 && !busy && (
          <ConfirmButton
            label="Disconnect all"
            confirm="Disconnect all assistants"
            onConfirm={() => void run(() => window.cal.mcp.revokeAllOAuthGrants(userId))}
          />
        )}
      </Row>
      {grants?.map(({ familyId, clientName, clientHost, scopes, lastUsedAt }) => (
        <Row
          key={familyId}
          label={`${clientName} (${clientHost})`}
          note={`${scopes.map(scopeText).join(", ")}. Last used ${dateText(lastUsedAt)}.`}
        >
          <RowButton
            danger
            disabled={busy}
            label={`Disconnect ${clientName} (${clientHost})`}
            onClick={() => void run(() => window.cal.mcp.revokeOAuthGrant(familyId))}
          >
            Disconnect
          </RowButton>
        </Row>
      ))}
    </>
  );
}

const dateText = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });

// What an assistant may do, shorter than on the page that asked (oauth/config.ts in the
// backend).
const SCOPES = new Map([
  ["tasks:read", "see to-dos, projects and areas"],
  ["habits:read", "see habits"],
  ["schedule:read", "see time blocks and shared busy times"],
  ["proposals:create", "suggest changes"],
  ["tasks:write", "change to-dos, projects and areas"],
  ["habits:write", "log and pause habits"],
  ["schedule:write", "change time blocks"],
  ["meetings:read", "read synced meeting summaries"],
]);
const scopeText = (scope: string) => SCOPES.get(scope) ?? scope;
