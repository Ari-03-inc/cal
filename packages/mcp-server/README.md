# @cal/mcp-server

Cal's MCP server without a transport: tools, resources and the schedule preview over a
`CalMcpBackend` ([src/types.ts](src/types.ts)). Web standards only, so the same code runs in a
Convex `httpAction` and in Electron.

```ts
const server = createMcpServer({ backend, version });
await handleMcpHttpRequest(server, request, { scopes, resourceMetadataUrl, allowedOrigins });
await handleMcpMessage(server, message, { trustedLocal: true }); // stdio, or a socket on this Mac
```

What a host must do:

- Over HTTP, check the token before calling, and pass its `scopes`. They are required, and leaving
  them out allows nothing. There is no way to ask for unrestricted access over HTTP.
- Pass `trustedLocal: true` to `handleMcpMessage` only for a caller already let in to the user's own
  Mac. Without it, or `scopes`, nothing is allowed.
- List the web origins that may call in `allowedOrigins`. A request with any other `Origin` gets a
  403, against DNS rebinding. Native apps and servers send none and aren't affected.
- Make `saveProposal` and `commitProposal` one transaction each, using `isReusable` and
  `commitVerdict`, and keep applied proposals for as long as retries should be recognized.
- Where a proposal can also be applied outside `commitProposal` (a remote one, on the user's Mac),
  answer `already_claimed` while someone else has it reserved.

What the server does whatever the backend returns:

- A remote backend's calendar is reduced to busy times, its coverage is never `full`, and it can't
  offer `manage_calendar_event`, transcripts or a meeting's structured summary.
- Names appear only to callers who may read them. Without `tasks:read` or `habits:read` a block is
  just "Busy", a write's receipt leaves out its summary, and calendar names need `schedule:read`.

## Protocol

`2026-07-28` (stateless) and `2025-11-25` (`initialize`, still without a session). Where the two
differ, the request's version decides.

A request is `2026-07-28` when its `Mcp-Protocol-Version` header or its `_meta` says so, or when it
is `server/discover`, which only that revision has. It must then have:

| What                                                                                    | Otherwise                |
| --------------------------------------------------------------------------------------- | ------------------------ |
| `Mcp-Protocol-Version` and `Mcp-Method` headers that match the body                     | 400, `-32020`            |
| An `Mcp-Name` header that matches, for `tools/call`, `resources/read` and `prompts/get` | 400, `-32020`            |
| `protocolVersion` and `clientCapabilities` in `params._meta`                            | `-32602` (400 over HTTP) |
| A method the revision still has, so not `initialize` or `ping`                          | `-32601` (404 over HTTP) |

`clientInfo` is optional in the spec and here. Notifications need no headers, since the spec doesn't
define any for them, but wrong ones are refused.

`2025-11-25` needs none of this. `initialize` always agrees on `2025-11-25`, because the newer
revision has no handshake.

Extras beyond the spec: `server/discover` also lists tools and resources, and it and `tools/list`
have an `ETag` that answers `304`.

## Decision: OAuth for the remote server (Stage 0)

**Status:** decided 2026-12-21 from reading the installed packages.

**Outstanding Stage 0 gate:** no live handshake has been run. Before remote MCP ships, both Claude.ai
and ChatGPT must connect to the dev Convex deployment and get through discovery, client
registration (CIMD), PKCE, consent, a tool call, a token refresh and a step-up after a 403. Until
that has passed and is recorded here, this decision is unproven.

- [ ] Claude.ai against dev Convex
- [ ] ChatGPT against dev Convex

**Decision:** write our own small OAuth 2.1 module in `packages/backend/convex/oauth/` (Web Crypto,
PKCE S256, CIMD, tokens with `aud: <site>/mcp`), and use the existing Better Auth Google session
only to know who is consenting at `/oauth/authorize`.

**Why not what we have** (`better-auth@1.6.33`, `@convex-dev/better-auth@0.12.6`):

| Need                                       | `mcp` / `oidc-provider` plugins in 1.6.33                                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tables in the Convex component             | Yes: `oauthApplication`, `oauthAccessToken`, `oauthConsent`                                                                                         |
| Runs in V8                                 | Likely: neither plugin imports `node:*` itself. Not run                                                                                             |
| RFC 8707 `resource`, token bound to `/mcp` | No. `resource` is never read from a request, access tokens are random strings with no audience, and `aud` is only in the ID token, as the client id |
| CIMD                                       | No. A `client_id` must already be a row in `oauthApplication`                                                                                       |
| PKCE always required                       | Only with `requirePKCE`, which is off by default                                                                                                    |
| Consent always asked                       | No, see below                                                                                                                                       |
| Refresh token rotation                     | No. A refresh issues a new pair and leaves the old one valid                                                                                        |
| Future                                     | `oidc-provider`, which `mcp` is built on, is deprecated and goes in the next major version                                                          |

**Consent, precisely.** The two plugins differ, and the one that serves MCP is the weaker:

- `mcp` (`plugins/mcp/authorize.mjs`) goes straight to issuing a code unless the client itself sends
  `prompt=consent`. It looks at neither earlier consent nor whether the client is trusted.
- `oidc-provider` on its own (`plugins/oidc-provider/authorize.mjs`) does ask, unless the client is
  configured as trusted (`skipConsent`) or the user already consented to every scope requested. With
  `prompt=none` and no consent it answers `consent_required`.

So missing consent is a reason not to use `mcp`, not `oidc-provider`. The rows on `resource`, CIMD
and deprecation are what rule out `oidc-provider`.

**Other options:**

- `@better-auth/oauth-provider@1.6.33` does bind audiences (`validAudiences`), but has no CIMD, and
  needs `oauthClient` and `oauthRefreshToken` tables the 0.12.6 component doesn't have. That means
  moving sign-in to a locally installed component.
- `@better-auth/cimd` needs `better-auth` 1.7, which 0.12.6 excludes (`<1.7.0`). The Convex package
  that allows 1.7 (0.13.1) dropped its OAuth tables, so it needs a local component too.

Both put working sign-in at risk for a feature that doesn't touch it. Look again if Cal moves to a
local Better Auth component for another reason.

**What M4.3 must get right, since it is now ours:** exact redirect URI matching, single-use codes,
revoking the whole family when a refresh token is reused, CSRF protection on consent, and fetching
CIMD documents safely.

**Fetching CIMD documents (M4.3).** A `client_id` is a URL that a stranger chooses and our server
fetches, so it is a way to reach things only the server can (SSRF).

- _The limit:_ Convex's V8 `fetch` can't tell us which IP address a name resolved to, or hold it to
  one we checked. A host that looks public can resolve to a private address, or change between a
  check and the fetch. Checking the URL is needed but isn't enough.
- _So, the network boundary:_ start with an explicit list of verified hosts, those of Claude and
  ChatGPT as seen in the live handshakes, and refuse every other `client_id` before any request.
  Opening it to any host first needs an egress proxy that resolves the name itself, refuses private,
  loopback, link-local and metadata addresses (IPv4 and IPv6), and connects to the address it
  checked.
- _The URL:_ HTTPS on the default port only. A host name, never an IP address, `localhost` or a
  single label. A path is required, and no user info, fragment, or `.` and `..` segments. Compare
  the exact string, not a normalized one.
- _The request:_ `redirect: "manual"`, and any redirect is a failure, so none can lead to a private
  address. No cookies or credentials.
- _The answer:_ status 200 and JSON only, a timeout of about 3 seconds for the whole of it, and a
  5 KB cap counted while reading rather than taken from `Content-Length`. Its `client_id` must equal
  the URL fetched, and the redirect URI must be one it lists.
- _Afterwards:_ cache good documents briefly, limit tries per user, and show the client's host on the
  consent page, since its name and logo are whatever it says they are.
