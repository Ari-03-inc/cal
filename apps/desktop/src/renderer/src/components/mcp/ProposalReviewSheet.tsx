import { ProposalReusedError, ProposalStaleError, readProposalReply, useCal } from "@cal/app-core";
import { IntentError, type Proposal } from "@cal/intents";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { RemoteAccount, RemoteClaim, RemoteProposal } from "../../../../shared/mcp";
import { useApp } from "../../lib/app";
import { now } from "../../lib/clock";
import {
  type CalendarCheck,
  checkCalendar,
  clashText,
  compileRemote,
  isWorse,
  type LocalEnv,
  type ReviewDay,
  reviewByDay,
} from "../../lib/remoteProposal";
import { formatWeekdayMonthDay } from "../../lib/time";
import { showToast } from "../../lib/toast";
import { closeOverlay, toggleOverlay } from "../../lib/ui";
import { offerUndo } from "../../lib/undo";
import { deviceZone } from "../../lib/zones";
import { ChangeItem, Warning } from "../AskAi";
import { Keycaps, Overlay } from "../ui";

/*
 * Reviews a change an assistant proposed over Remote MCP, opened by its link
 * (dev.aritra.cal://proposal/<id>). It is worked out again here, against this Mac's calendars
 * and records, and again whenever those change. Nothing is saved until the user applies it,
 * and then only after this Mac has claimed it on the server (main/mcp/remote.ts).
 */

interface Review {
  proposal: Proposal;
  // What the calendar had against it.
  check: CalendarCheck;
  days: ReviewDay[];
  warnings: string[];
}

type Phase =
  | { kind: "loading" }
  // Nothing to review. `signIn` and `retry` say what may help.
  | { kind: "message"; text: string; signIn?: boolean; retry?: boolean }
  | { kind: "review"; review: Review };

const fieldOf = (error: unknown, field: "code" | "message") => {
  const value: unknown =
    typeof error === "object" && error !== null ? Reflect.get(error, field) : undefined;
  return typeof value === "string" ? value : undefined;
};

// Main rejects with a plain { code, message }, whose message is for the user.
function unreachable(error: unknown): Phase {
  const code = fieldOf(error, "code");
  const signIn = code === "signed_out" || code === "needs_sign_in";
  const text = (code && fieldOf(error, "message")) || "Couldn't load this change. Try again.";
  return { kind: "message", text, signIn, retry: !signIn };
}

const APPLIED = "This change was already applied.";

const EXPIRED = "This change has expired. Ask the assistant to propose it again.";
const MISSING =
  "There's no such change on this account. It may have been cleared, or belong to another account.";

// Why a proposal can't be reviewed, or undefined when it can.
function settled(remote: RemoteProposal | null) {
  if (!remote) return MISSING;
  if (remote.status === "applied") return APPLIED;
  if (remote.status !== "pending" || remote.expiresAt <= now().getTime()) return EXPIRED;
  return undefined;
}

// Why the server wouldn't let this Mac apply it.
const REFUSED: Record<Exclude<RemoteClaim, "claimed">, string> = {
  already_claimed:
    "Another Mac is already applying this change. If it doesn't show up there, ask the assistant to propose it again.",
  already_applied: APPLIED,
  expired: EXPIRED,
  settled: EXPIRED,
  not_found: MISSING,
};

// Why applying stopped before anything was written: the sheet is gone or for another account
// now, or the calendar has something the user hasn't been shown.
class Interrupted extends Error {
  constructor(readonly by: "gone" | "calendar") {
    super("Nothing was applied");
  }
}

// Tells the server, so that the assistant can't apply the same change there. Until it knows,
// this Mac's claim keeps everyone else off, so trying again later is safe.
function finalize(proposalId: string, by: RemoteAccount) {
  window.cal.mcp.markRemoteProposalFinalized(proposalId, by).then(
    (counted) => {
      if (!counted)
        showToast("This change was also settled elsewhere. Undo it here if you see it twice.");
    },
    (error: unknown) => {
      // Not this account's business any more.
      if (fieldOf(error, "code") === "account_changed") return;
      showToast("Applied here, but Cal's server couldn't be told.", {
        label: "Try again",
        run: () => finalize(proposalId, by),
      });
    },
  );
}

export function ProposalReviewSheet({ proposalId }: { proposalId: string }) {
  const { source, actions, history } = useCal();
  const { account, device } = useApp();
  const [remote, setRemote] = useState<RemoteProposal>();
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [applying, setApplying] = useState(false);
  // While what is on screen is being worked out again, and may be out of date.
  const [recompiling, setRecompiling] = useState(false);
  // Why the changes have to be looked at again.
  const [notice, setNotice] = useState<string>();
  // Set at once, so a second press of ⌘↩ finds them.
  const busy = useRef(false);
  const compiling = useRef(false);
  const open = useRef(true);
  // Counts sign-ins and sign-outs: what was started before one counts for nothing after it.
  const epoch = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [round, setRound] = useState(0);
  // The user's own zone, as the server uses, and not one they happen to be viewing.
  const zone = account.primaryZone ?? deviceZone;
  const env: LocalEnv = useMemo(
    () => ({
      source,
      calendar: window.cal.calendar,
      actions,
      account,
      device,
      zone,
      now,
      newId: () => crypto.randomUUID(),
      ai: window.cal.ai,
    }),
    [source, actions, account, device, zone],
  );

  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  // Another account's change is taken off the screen at once, then looked for on this one.
  useEffect(
    () =>
      window.cal.auth.onChange(() => {
        epoch.current += 1;
        setRemote(undefined);
        setPhase({ kind: "loading" });
        setAttempt((count) => count + 1);
      }),
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` loads it again.
  useEffect(() => {
    let current = true;
    const started = epoch.current;
    const wanted = () => current && epoch.current === started;
    setRemote(undefined);
    setNotice(undefined);
    setPhase({ kind: "loading" });
    const load = async () => {
      const found = await window.cal.mcp.fetchRemoteProposal(proposalId);
      const applied = (await source.ledger?.isApplied(proposalId)) ?? false;
      if (!wanted()) return;
      // Applied here while the server couldn't be told.
      if (applied && found?.status === "pending") finalize(proposalId, found.account);
      const text = applied ? APPLIED : settled(found);
      if (text) setPhase({ kind: "message", text });
      else if (found) setRemote(found);
    };
    load().catch((error: unknown) => wanted() && setPhase(unreachable(error)));
    return () => {
      current = false;
    };
  }, [proposalId, source, attempt]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` works it out again.
  useEffect(() => {
    if (!remote) return;
    const started = epoch.current;
    // Counts compiles, so that only the newest one shows.
    let latest = 0;
    const compile = async () => {
      // What is being applied stays on screen; a new `round` follows if it isn't applied.
      if (busy.current) return;
      const mine = ++latest;
      compiling.current = true;
      setRecompiling(true);
      let next: Phase;
      try {
        const proposal = await compileRemote(remote, env);
        const [check, review] = await Promise.all([
          checkCalendar(proposal, env),
          reviewByDay(proposal, env),
        ]);
        next = { kind: "review", review: { proposal, check, ...review } };
      } catch (error) {
        next =
          error instanceof IntentError
            ? {
                kind: "message",
                text: `This change no longer fits what's in Cal. ${error.message}`,
                retry: true,
              }
            : { kind: "message", text: "Couldn't work out this change. Try again.", retry: true };
      }
      if (mine !== latest || epoch.current !== started) return;
      compiling.current = false;
      setRecompiling(false);
      setPhase(next);
    };
    void compile();
    const stops = [
      source.subscribe(() => void compile()),
      window.cal.calendar.onChange?.(() => void compile()),
    ];
    return () => {
      latest = -1;
      for (const stop of stops) stop?.();
    };
  }, [remote, source, env, round]);

  const review = phase.kind === "review" ? phase.review : undefined;
  const canApply = !!review && review.proposal.changes.length > 0 && !applying && !recompiling;

  async function apply() {
    if (!review || !remote || !canApply || busy.current || compiling.current) return;
    const { proposal, check } = review;
    const { mcp } = window.cal;
    const by = remote.account;
    const started = epoch.current;
    const sameAccount = () => epoch.current === started;
    const wanted = () => open.current && sameAccount();
    busy.current = true;
    setApplying(true);
    setNotice(undefined);
    // Shows `next` in place of the changes, which must be loaded again to be reviewed again.
    const refuse = (next: Phase) => {
      if (!wanted()) return;
      setRemote(undefined);
      setPhase(next);
    };
    let claimed = false;
    try {
      // From here on, neither the assistant nor another Mac can apply it.
      const claim = await mcp.claimRemoteProposal(proposalId, by);
      if (claim !== "claimed") {
        refuse({ kind: "message", text: REFUSED[claim] });
        return;
      }
      claimed = true;
      // In turn with the window's other edits, and one ⌘Z takes it back.
      await history.adopt(async () => {
        if (!wanted()) throw new Interrupted("gone");
        // The calendar can change without saying so in time, and main can't check it.
        const latest = await checkCalendar(proposal, env);
        if (!wanted()) throw new Interrupted("gone");
        if (isWorse(check, latest)) throw new Interrupted("calendar");
        const reply = await mcp.applyRemoteProposal(
          proposal,
          // The sheet said so, and the user applied it all the same.
          { allowPartialCoverage: proposal.requiresLocalFinalization },
          by,
        );
        const entry = readProposalReply(reply);
        claimed = false;
        return entry;
      });
      finalize(proposalId, by);
      if (sameAccount()) offerUndo(history, `Applied: ${proposal.label}`);
      if (wanted()) closeOverlay();
    } catch (error) {
      if (error instanceof Interrupted) {
        if (error.by === "calendar" && wanted())
          setNotice("Your calendar changed, so nothing was applied. Check the times again.");
      } else if (error instanceof ProposalReusedError) refuse({ kind: "message", text: APPLIED });
      else if (error instanceof ProposalStaleError)
        refuse({
          kind: "message",
          text: "Something this would change has been edited meanwhile. Review it again.",
          retry: true,
        });
      else if (fieldOf(error, "code")) refuse(unreachable(error));
      else
        refuse({
          kind: "message",
          text: "Couldn't make these changes. Try again.",
          retry: true,
        });
    } finally {
      // Nothing was written, so others may have it. Main keeps the claim if it was after all.
      // When this fails the claim is still this Mac's, and runs out with the proposal.
      if (claimed) await mcp.releaseRemoteProposal(proposalId, by).catch(() => undefined);
      busy.current = false;
      if (open.current) {
        setApplying(false);
        setRound((count) => count + 1);
      }
    }
  }

  return (
    <Overlay
      onClose={closeOverlay}
      width={520}
      label="Review proposed change"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") closeOverlay();
        else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void apply();
        else return;
        event.preventDefault();
      }}
    >
      <div className="flex max-h-[76vh] flex-col">
        <header className="flex flex-col gap-1 px-4 pt-4 pb-3">
          <h2
            className="text-title-3 font-semibold text-ink outline-none"
            tabIndex={-1}
            ref={focusHeading}
          >
            {remote?.label ?? "Proposed change"}
          </h2>
          <p className="text-small text-ink-3">
            Proposed by an assistant connected to your account
          </p>
          {review && <Coverage full={review.check.full} />}
        </header>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 pb-4">
          {phase.kind === "loading" && (
            <p role="status" className="text-small text-ink-2 motion-safe:animate-pulse">
              Checking your calendars…
            </p>
          )}
          {phase.kind === "message" && (
            <p role="alert" className="text-body text-ink-2">
              {phase.text}
            </p>
          )}
          {review && notice && (
            <p role="alert" className="text-body text-ink">
              {notice}
            </p>
          )}
          {review && <Changes review={review} zone={zone} />}
        </div>
        <footer className="flex min-h-11 items-center gap-2 border-edge border-t px-4 py-2 text-small text-ink-3">
          <span className="flex-1">{review && "Nothing is saved until you apply it"}</span>
          <Button onClick={closeOverlay}>
            {review ? "Cancel" : "Close"}
            <Keycaps binding="escape" />
          </Button>
          {phase.kind === "message" && phase.signIn && (
            <Button onClick={() => toggleOverlay("signIn")}>Sign in</Button>
          )}
          {phase.kind === "message" && phase.retry && (
            <Button onClick={() => setAttempt((count) => count + 1)}>Try again</Button>
          )}
          {review && (
            <button
              type="button"
              disabled={!canApply}
              onClick={() => void apply()}
              className="flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-accent-solid px-2 text-small font-medium text-white disabled:opacity-50"
            >
              Apply to Cal
              <Keycaps binding="mod+enter" />
            </button>
          )}
        </footer>
      </div>
    </Overlay>
  );
}

const focusHeading = (heading: HTMLHeadingElement | null) => heading?.focus();

function Button({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-small font-medium text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] hover:bg-hover"
    >
      {children}
    </button>
  );
}

// Whether the times were checked against this Mac's calendars.
function Coverage({ full }: { full: boolean }) {
  return (
    <span
      data-coverage={full ? "full" : "cal_only"}
      className="mt-1 flex w-fit items-center gap-1.5 rounded-md bg-hover px-2 py-0.5 text-small text-ink-2"
    >
      <span className={`h-1.5 w-1.5 rounded-full ${full ? "bg-success" : "bg-warning"}`} />
      {full
        ? "Checked against the calendars you show in Cal"
        : "Cal can't see your calendars, so times may clash"}
    </span>
  );
}

function Changes({ review: { days, warnings, check }, zone }: { review: Review; zone: string }) {
  return (
    <>
      {check.clashes.length > 0 && (
        <section aria-label="Calendar conflicts" className="flex flex-col gap-1">
          {check.clashes.map((clash) => (
            <Warning key={clash.key} text={clashText(clash, zone)} />
          ))}
        </section>
      )}
      {days.length === 0 && <p className="text-small text-ink-2">Nothing to change.</p>}
      {days.map(({ day, lines }) => (
        <section key={day ?? "none"} data-day={day ?? "none"}>
          <h3 className="mb-1 text-caption font-medium text-ink-3">
            {day ? formatWeekdayMonthDay(day) : "No date"}
          </h3>
          <ul className="flex flex-col gap-1.5">
            {lines.map((line) => (
              <ChangeItem key={line.key} line={line} />
            ))}
          </ul>
        </section>
      ))}
      {warnings.map((warning) => (
        <Warning key={warning} text={warning} />
      ))}
    </>
  );
}
