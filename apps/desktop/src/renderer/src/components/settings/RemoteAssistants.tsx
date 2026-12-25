import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { McpState, RemoteGrant } from "../../../../shared/mcp";
import { type Account, mustSignIn } from "../../lib/account";
import { mcpErrorMessage } from "../../lib/mcp";
import { showToast } from "../../lib/toast";
import { toggleOverlay } from "../../lib/ui";
import { Switch } from "../ui";
import { ConfirmButton, Disclosure, Row, RowButton } from "./controls";

/*
 * The apps connected to the user's account over Remote MCP, and what they may know of this
 * Mac's calendars. Both are the account's, so they need someone signed in. What can't wait for
 * that shows whatever the sign-in: busy times still shared or still to be deleted, and why. An
 * expired sign-in can still ask for them to be deleted, those from other Macs too.
 */

const SHARE = "Share when you're busy";

export function RemoteAssistants({
  state: { shareBusySlots, clearingBusySlots, busySlotsError },
  account,
  children,
}: {
  state: McpState;
  account: Account;
  // How to connect an app, for someone signed in.
  children: ReactNode;
}) {
  const signIn = mustSignIn(account);
  const { auth } = account;
  // Each call names the account on screen, in case another has signed in since.
  const userId = auth.status === "signedIn" ? auth.userId : undefined;
  // The new state arrives through `onChange`.
  const run = (work: Promise<McpState>) =>
    void work.catch((error: unknown) => showToast(mcpErrorMessage(error)));
  return (
    <>
      {signIn ? (
        <Row
          label="Sign in to Cal"
          note={
            userId
              ? "Your sign-in has expired. Sign in again to see and connect apps."
              : "Apps such as Claude.ai and ChatGPT connect to your Cal account"
          }
        >
          <RowButton onClick={() => toggleOverlay("signIn")}>Sign in…</RowButton>
        </Row>
      ) : (
        userId && (
          <>
            {/* One account's list never shows for another. */}
            <Connected key={userId} userId={userId} />
            {children}
          </>
        )
      )}
      {(userId !== undefined || shareBusySlots || clearingBusySlots) && (
        <>
          <Row
            label={SHARE}
            note="Lets connected apps plan around your calendar. Sends only start and end times."
          >
            <Switch
              checked={shareBusySlots}
              // Turning it on needs a sign-in that works; turning it off never waits for one.
              disabled={userId === undefined || (signIn && !shareBusySlots)}
              onChange={(value) => userId && run(window.cal.mcp.setShareBusySlots(value, userId))}
              label={SHARE}
            />
          </Row>
          <Disclosure label="Details">
            <p className="px-3 py-2 text-small text-ink-3">
              Uploads only the start and end times of busy events in your visible calendars, for the
              past 24 hours and next 30 days. All-day, declined and free events are left out, and so
              are hidden calendars and those you treat as free. Never titles, notes, attendees or
              calendar names. Turning this off deletes the uploaded times right away.
            </p>
            {userId && (
              <div className="border-t border-grid">
                <Row
                  label="Uploaded busy times"
                  note="Clearing them deletes those from all your Macs, whether or not this one shares, and turns sharing off here"
                >
                  <RowButton
                    label="Clear uploaded busy times now"
                    onClick={() => run(window.cal.mcp.clearBusySlots(userId))}
                  >
                    Clear now
                  </RowButton>
                </Row>
              </div>
            )}
          </Disclosure>
        </>
      )}
      {clearingBusySlots && (
        <p role="status" className="border-t border-grid px-3 py-2 text-small text-ink-2">
          Your uploaded busy times are not all deleted yet. Cal deletes them as soon as it is online
          and signed in to the account that shared them.
        </p>
      )}
      {busySlotsError && (
        <p role="alert" className="border-t border-grid px-3 py-2 text-small text-danger">
          {busySlotsError}
        </p>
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
        label="Connected apps"
        note={
          error ??
          (grants?.length === 0
            ? "None are connected"
            : "A disconnected app can't renew its access. What it already has runs out within 15 minutes.")
        }
      >
        <RowButton disabled={busy} label="Refresh connected apps" onClick={() => void run()}>
          Refresh
        </RowButton>
        {grants && grants.length >= 2 && !busy && (
          <ConfirmButton
            label="Disconnect all"
            confirm="Disconnect all apps"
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

// What an app may do, shorter than on the page that asked (oauth/config.ts in the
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
