/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as crons from "../crons.js";
import type * as handoff from "../handoff.js";
import type * as http from "../http.js";
import type * as mcp from "../mcp.js";
import type * as mcp_backend from "../mcp/backend.js";
import type * as mcp_http from "../mcp/http.js";
import type * as mcp_store from "../mcp/store.js";
import type * as oauth_authorize from "../oauth/authorize.js";
import type * as oauth_cimd from "../oauth/cimd.js";
import type * as oauth_config from "../oauth/config.js";
import type * as oauth_crypto from "../oauth/crypto.js";
import type * as oauth_page from "../oauth/page.js";
import type * as oauth_store from "../oauth/store.js";
import type * as oauth_token from "../oauth/token.js";
import type * as oauth_verify from "../oauth/verify.js";
import type * as sync from "../sync.js";
import type * as syncApply from "../syncApply.js";
import type * as syncTables from "../syncTables.js";
import type * as users from "../users.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  crons: typeof crons;
  handoff: typeof handoff;
  http: typeof http;
  mcp: typeof mcp;
  "mcp/backend": typeof mcp_backend;
  "mcp/http": typeof mcp_http;
  "mcp/store": typeof mcp_store;
  "oauth/authorize": typeof oauth_authorize;
  "oauth/cimd": typeof oauth_cimd;
  "oauth/config": typeof oauth_config;
  "oauth/crypto": typeof oauth_crypto;
  "oauth/page": typeof oauth_page;
  "oauth/store": typeof oauth_store;
  "oauth/token": typeof oauth_token;
  "oauth/verify": typeof oauth_verify;
  sync: typeof sync;
  syncApply: typeof syncApply;
  syncTables: typeof syncTables;
  users: typeof users;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  betterAuth: import("@convex-dev/better-auth/_generated/component.js").ComponentApi<"betterAuth">;
};
