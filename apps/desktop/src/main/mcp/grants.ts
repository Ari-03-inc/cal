import type { Session } from "@cal/sync";
import type { McpBridge } from "../../shared/mcp";
import { accountChanged } from ".";
import { reach } from "./remote";

export type OAuthGrants = Pick<
  McpBridge,
  "listOAuthGrants" | "revokeOAuthGrant" | "revokeAllOAuthGrants"
>;

/** The assistants the signed-in user has let in over Remote MCP, and ending that. */
export const oauthGrants = (
  session: Pick<Session, "account" | keyof OAuthGrants>,
): OAuthGrants => ({
  // The window may still show the account from before. That is checked in the same step as each
  // call, which is then bound to this account.
  async listOAuthGrants(accountId) {
    const { user, generation } = session.account();
    if (user !== accountId) throw accountChanged();
    const grants = await reach(() => session.listOAuthGrants());
    const current = session.account();
    // Never one account's list to another.
    if (current.user !== user || current.generation !== generation) throw accountChanged();
    return grants;
  },
  revokeOAuthGrant: (familyId) => reach(() => session.revokeOAuthGrant(familyId)),
  async revokeAllOAuthGrants(accountId) {
    if (session.account().user !== accountId) throw accountChanged();
    return reach(() => session.revokeAllOAuthGrants());
  },
});
