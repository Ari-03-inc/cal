import type { GenericSchema, SchemaDefinition } from "convex/server";
import { convexTest } from "convex-test";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { base64Url, sha256 } from "../convex/oauth/crypto";
import schema from "../convex/schema";
import type { SyncOp } from "../convex/syncApply";

/*
 * A whole deployment in memory: Cal's functions, Better Auth's component with real sessions,
 * and the web as `web` has it, for clients' documents.
 */

export const SITE = "https://cal-test.convex.site";
export const RESOURCE = `${SITE}/mcp`;
export const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
export const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
export const VERIFIER = "v".repeat(64);

const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
  "sign",
  "verify",
]);
export const PRIVATE_KEY = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
export const PKCS8 = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(
  await crypto.subtle.exportKey("pkcs8", pair.privateKey),
).toString("base64")}\n-----END PRIVATE KEY-----`;

Object.assign(process.env, {
  CONVEX_SITE_URL: SITE,
  MCP_JWT_PRIVATE_KEY: PRIVATE_KEY,
  BETTER_AUTH_SECRET: base64Url(crypto.getRandomValues(new Uint8Array(32))),
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
});

// convex-test normally uses Vite's import.meta.glob; under bun we list modules by hand.
const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/_generated/server.js": () => import("../convex/_generated/server.js"),
  "../convex/auth.ts": () => import("../convex/auth"),
  "../convex/http.ts": () => import("../convex/http"),
  "../convex/mcp.ts": () => import("../convex/mcp"),
  "../convex/mcp/store.ts": () => import("../convex/mcp/store"),
  "../convex/oauth/store.ts": () => import("../convex/oauth/store"),
  "../convex/sync.ts": () => import("../convex/sync"),
};
// Better Auth's component. Its own test helper needs Vite, and naming its source files in
// plain imports would have them checked by this project's compiler options.
const component = "../../../node_modules/@convex-dev/better-auth/src/component";
const betterAuthSchema: SchemaDefinition<GenericSchema, boolean> = (
  await import(`${component}/schema.ts`)
).default;
const componentModules = Object.fromEntries(
  ["_generated/api.ts", "_generated/server.ts", "adapter.ts"].map((file) => [
    `${component}/${file}`,
    () => import(`${component}/${file}`),
  ]),
);

export const claudeDocument = {
  client_id: CLAUDE,
  client_name: "Claude",
  redirect_uris: [REDIRECT],
};

export function deployment() {
  const t = convexTest(schema, modules);
  t.registerComponent("betterAuth", betterAuthSchema, componentModules);

  /** A new user, signed in both in a browser (`cookie`) and in Cal (`client`). */
  async function signUp(name: string) {
    const email = `${name}@example.com`;
    const response = await t.fetch("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: SITE },
      body: JSON.stringify({ email, password: "correct horse battery", name }),
    });
    if (!response.ok) throw new Error(await response.text());
    const cookie = response.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ");
    const user = await t.run((ctx) =>
      ctx.db
        .query("users")
        .withIndex("email", (q) => q.eq("email", email))
        .unique(),
    );
    if (!user?.authId) throw new Error("No Cal user was made");
    const client = t.withIdentity({ subject: user.authId });
    return {
      userId: user._id,
      email,
      cookie,
      client,
      upload: (device: string, ...ops: SyncOp[]) =>
        client.mutation(api.sync.upload, { device, ops }),
      pull: (after = 0) => client.query(api.sync.pull, { after }),
    };
  }
  return { t, signUp };
}

export type Deployment = ReturnType<typeof deployment>;
export type User = Awaited<ReturnType<Deployment["signUp"]>>;
export type UserId = Id<"users">;

export const authorizeParams = async (over: Record<string, string> = {}) => ({
  response_type: "code",
  client_id: CLAUDE,
  redirect_uri: REDIRECT,
  scope: "tasks:read tasks:write",
  state: "st&te",
  resource: RESOURCE,
  code_challenge: await sha256(VERIFIER),
  code_challenge_method: "S256",
  ...over,
});

export const form = (fields: Record<string, string>, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
  body: new URLSearchParams(fields).toString(),
});
