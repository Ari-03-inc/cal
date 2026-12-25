import {
  type ApplicableProposal,
  applyToStore,
  type ProposalOptions,
  type ProposalReply,
  proposalReply,
} from "@cal/app-core";
import { type LocalStore, type Session, SessionError } from "@cal/sync";
import type { RemoteAccount, RemoteClaim, RemoteProposal } from "../../shared/mcp";
import { isObject } from "../ai/input";
import { checkProposalTables } from "../data";
import { SCHEME } from "../scheme";
import { LocalMcpError } from ".";

/*
 * Changes proposed over Remote MCP. The server can't see this Mac's calendars, so an
 * assistant links here (dev.aritra.cal://proposal/<id>) for the user to check them first.
 *
 * Applying one takes three steps: claim it on the server, apply it here in one transaction,
 * then tell the server, again and again if need be. Were it applied before it was claimed, an
 * assistant could apply it there at the same time. If nothing is written, the claim goes back.
 *
 * Everything is bound to the sign-in the proposal was fetched under, checked last in the same
 * synchronous step that writes, so one account's proposal never reaches another's records.
 */

const PROPOSAL_ID = /^prop_[A-Za-z0-9_-]{1,100}$/;

export const isProposalId = (value: unknown): value is string =>
  typeof value === "string" && PROPOSAL_ID.test(value);

/** The proposal `url` links to; undefined for every other link, however close. */
export function proposalIn(url: string) {
  const prefix = `${SCHEME}://proposal/`;
  const id = url.startsWith(prefix) ? url.slice(prefix.length) : undefined;
  return isProposalId(id) ? id : undefined;
}

const MESSAGES = {
  signed_out: "Sign in to Cal on this Mac with the account the assistant uses.",
  needs_sign_in: "Your session has ended. Sign in to Cal again.",
  offline: "Couldn't reach Cal's server. Check your connection, then try again.",
};

// Runs a call to the server, putting whatever goes wrong in words for the user.
export async function reach<T>(call: () => Promise<T>) {
  try {
    return await call();
  } catch (error) {
    // Anything else is the network, or the server refusing in words not meant for the user.
    const code = error instanceof SessionError ? error.code : "offline";
    throw new LocalMcpError(code, MESSAGES[code]);
  }
}

// As the server sends it: with its owner, instead of the sign-in it was fetched under.
type Sent = Omit<RemoteProposal, "account"> & { ownerId: string };

const isSent = (value: unknown): value is Sent =>
  isObject(value) &&
  isProposalId(value.proposalId) &&
  typeof value.ownerId === "string" &&
  typeof value.label === "string" &&
  typeof value.status === "string" &&
  typeof value.expiresAt === "number" &&
  Array.isArray(value.intents);

function readProposal(json: string): Sent {
  let proposal: unknown;
  try {
    proposal = JSON.parse(json);
  } catch {
    // Refused below, as anything else that isn't a proposal.
  }
  if (!isSent(proposal))
    throw new LocalMcpError("unreadable", "This version of Cal can't read that change.");
  return proposal;
}

export interface RemoteProposalOptions {
  session: Pick<
    Session,
    | "account"
    | "remoteProposal"
    | "claimRemoteProposal"
    | "releaseRemoteProposal"
    | "finalizeRemoteProposal"
  >;
  store: LocalStore;
}

export function remoteProposals({ session, store }: RemoteProposalOptions) {
  // What this Mac has claimed and not applied yet, each with the sign-in it was claimed under.
  const held = new Map<string, RemoteAccount>();
  // Serialize claim, release and finalize per proposal so a delayed release from one review
  // can never race with or wipe a reopened review's claim.
  const queues = new Map<string, Promise<unknown>>();
  const active = new Map<string, number>();
  const serialize = <T>(proposalId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(proposalId) ?? Promise.resolve();
    active.set(proposalId, (active.get(proposalId) ?? 0) + 1);
    const next = prev.then(async () => {
      try {
        return await fn();
      } finally {
        const remaining = (active.get(proposalId) ?? 1) - 1;
        if (remaining <= 0) active.delete(proposalId);
        else active.set(proposalId, remaining);
      }
    });
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(proposalId, tail);
    void tail.then(() => {
      if (queues.get(proposalId) === tail) queues.delete(proposalId);
    });
    return next;
  };

  const changed = () =>
    new LocalMcpError(
      "account_changed",
      "The account signed in to Cal has changed. Nothing was applied. Try again.",
    );
  // Throws unless `account` is still signed in and it is its records that are here.
  const check = ({ user, generation }: RemoteAccount) => {
    const now = session.account();
    if (now.user !== user || now.generation !== generation || store.user !== user) throw changed();
  };
  return {
    async fetchRemoteProposal(proposalId: string): Promise<RemoteProposal | null> {
      const { user, generation } = session.account();
      if (!user) throw new LocalMcpError("signed_out", MESSAGES.signed_out);
      const account = { user, generation };
      const json = await reach(() => session.remoteProposal(proposalId));
      // An answer that comes after someone else signed in is thrown away.
      check(account);
      if (json === null) return null;
      const { ownerId, ...proposal } = readProposal(json);
      // While another account is signing in, the server may already answer for that one.
      if (ownerId !== account.user) throw changed();
      return { ...proposal, account };
    },

    claimRemoteProposal(proposalId: string, account: RemoteAccount): Promise<RemoteClaim> {
      return serialize(proposalId, async () => {
        check(account);
        // Saved first, so that if the answer is lost, asking again finds the claim to be ours.
        const claimId = store.proposalClaim(proposalId);
        const outcome = await reach(() => session.claimRemoteProposal(proposalId, claimId));
        check(account);
        if (outcome === "claimed") held.set(proposalId, account);
        // One applied here is still to be reported, under the claim it was applied with.
        else if (!store.isProposalApplied(proposalId)) store.forgetProposalClaim(proposalId);
        return outcome;
      });
    },

    releaseRemoteProposal(proposalId: string, account: RemoteAccount): Promise<void> {
      held.delete(proposalId);
      return serialize(proposalId, async () => {
        check(account);
        // Once applied here, no one else may ever have it.
        if (store.isProposalApplied(proposalId)) return;
        const claimId = store.savedProposalClaim(proposalId);
        if (!claimId) return;
        await reach(() => session.releaseRemoteProposal(proposalId, claimId));
        check(account);
        if (store.savedProposalClaim(proposalId) === claimId) store.forgetProposalClaim(proposalId);
      });
    },

    // Synchronous from the check to the last write, so nothing gets between them.
    applyRemoteProposal(
      proposal: ApplicableProposal,
      options: ProposalOptions,
      account: RemoteAccount,
    ): ProposalReply {
      const claimed = held.get(proposal.id);
      if (!claimed || (active.get(proposal.id) ?? 0) > 0)
        throw new LocalMcpError("not_claimed", "Couldn't make these changes. Try again.");
      if (claimed.user !== account.user || claimed.generation !== account.generation)
        throw changed();
      check(account);
      const reply = proposalReply(() => {
        checkProposalTables(proposal);
        return applyToStore(store, proposal, options);
      });
      if (reply.ok) held.delete(proposal.id);
      return reply;
    },

    markRemoteProposalFinalized(proposalId: string, account: RemoteAccount): Promise<boolean> {
      return serialize(proposalId, async () => {
        check(account);
        if (!store.isProposalApplied(proposalId)) return false;
        const claimId = store.savedProposalClaim(proposalId);
        // The server has answered before.
        if (!claimId) return true;
        const counted = await reach(() => session.finalizeRemoteProposal(proposalId, claimId));
        check(account);
        if (counted) store.forgetProposalClaim(proposalId);
        return counted;
      });
    },
  };
}

export type RemoteProposals = ReturnType<typeof remoteProposals>;
