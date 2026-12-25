import type { ApplicableProposal } from "@cal/app-core";
import type { IpcMainInvokeEvent } from "electron";
import { channels } from "../../shared/api";
import type { McpMethod, McpReply, RemoteAccount } from "../../shared/mcp";
import { isObject } from "../ai/input";
import { LocalMcpError, type McpCalls, toMcpErrorInfo } from ".";
import type { OAuthGrants } from "./grants";
import { prefsPatch } from "./prefs";
import { isProposalId, type RemoteProposals } from "./remote";

// A random id the server made up.
const FAMILY_ID = /^[A-Za-z0-9_-]{1,100}$/;

const invalid = (what: string) => new LocalMcpError("invalid_input", `Invalid ${what}.`);

// Lets Cal's windows see and change Local MCP. `handleFrom` refuses any page but Cal's own;
// the arguments are checked here.
export function registerMcpIpc(
  handleFrom: (
    channel: string,
    fn: (event: IpcMainInvokeEvent, call: unknown) => Promise<McpReply>,
  ) => void,
  mcp: McpCalls,
  remote: RemoteProposals,
  grants: OAuthGrants,
) {
  const proposalId = (value: unknown) => {
    if (!isProposalId(value)) throw invalid("proposal");
    return value;
  };
  const account = (value: unknown): RemoteAccount => {
    if (!isObject(value)) throw invalid("account");
    const { user, generation } = value;
    if (typeof user !== "string" || typeof generation !== "number") throw invalid("account");
    return { user, generation };
  };
  const userId = (value: unknown) => {
    if (typeof value !== "string" || !value) throw invalid("account");
    return value;
  };
  // As with `applyProposal`, what is in it is Cal's own window's word.
  const isApplicable = (value: unknown): value is ApplicableProposal =>
    isObject(value) &&
    isProposalId(value.id) &&
    [value.changes, value.preconditions, value.collectionPreconditions].every(Array.isArray);
  const methods: Record<McpMethod, (args: readonly unknown[]) => unknown> = {
    state: () => mcp.state(),
    setPrefs: ([value]) => {
      const patch = prefsPatch(value);
      if (!patch) throw invalid("settings");
      return mcp.setPrefs(patch);
    },
    installClaudeDesktop: () => mcp.installClaudeDesktop(),
    fetchRemoteProposal: ([id]) => remote.fetchRemoteProposal(proposalId(id)),
    claimRemoteProposal: ([id, by]) => remote.claimRemoteProposal(proposalId(id), account(by)),
    releaseRemoteProposal: ([id, by]) => remote.releaseRemoteProposal(proposalId(id), account(by)),
    applyRemoteProposal: ([proposal, options, by]) => {
      if (!isApplicable(proposal)) throw invalid("proposal");
      const allowPartialCoverage = isObject(options) && options.allowPartialCoverage === true;
      return remote.applyRemoteProposal(proposal, { allowPartialCoverage }, account(by));
    },
    markRemoteProposalFinalized: ([id, by]) =>
      remote.markRemoteProposalFinalized(proposalId(id), account(by)),
    setShareBusySlots: ([enabled, accountId]) => {
      if (typeof enabled !== "boolean") throw invalid("settings");
      return mcp.setShareBusySlots(enabled, userId(accountId));
    },
    clearBusySlots: ([accountId]) => mcp.clearBusySlots(userId(accountId)),
    listOAuthGrants: ([accountId]) => grants.listOAuthGrants(userId(accountId)),
    revokeOAuthGrant: ([id]) => {
      if (typeof id !== "string" || !FAMILY_ID.test(id)) throw invalid("assistant");
      return grants.revokeOAuthGrant(id);
    },
    revokeAllOAuthGrants: ([accountId]) => grants.revokeAllOAuthGrants(userId(accountId)),
  };
  const isMethod = (method: unknown): method is McpMethod =>
    typeof method === "string" && Object.hasOwn(methods, method);
  handleFrom(channels.mcp, async (_event, call) => {
    try {
      if (!isObject(call) || !isMethod(call.method) || !Array.isArray(call.args))
        throw invalid("call");
      return { ok: true, value: await methods[call.method](call.args) };
    } catch (error) {
      return { ok: false, error: toMcpErrorInfo(error) };
    }
  });
}
