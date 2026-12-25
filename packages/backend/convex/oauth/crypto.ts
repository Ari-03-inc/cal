/*
 * The cryptography behind Remote MCP's OAuth server. Web Crypto only, as Convex's runtime has
 * no Node modules.
 */

const encoder = new TextEncoder();
const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ES256_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

export const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

// Throws when `text` isn't base64url.
export function fromBase64Url(text: string) {
  if (!/^[\w-]*$/.test(text)) throw new Error("Not base64url");
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** SHA-256 as base64url: PKCE's S256, and how codes and tokens are stored. */
export const sha256 = async (text: string) =>
  base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));

// 256 random bits.
export const randomToken = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

/** Whether two strings are equal, taking as long wherever they differ. Their length may show. */
export function timingSafeEqual(a: string, b: string) {
  const [left, right] = [encoder.encode(a), encoder.encode(b)];
  let diff = left.length ^ right.length;
  for (let i = 0; i < left.length; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

export interface PublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export interface OAuthKeys {
  // Signs and checks access tokens.
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicJwk: PublicJwk;
  kid: string;
  // Signs consent forms.
  consentKey: CryptoKey;
}

// The private key in `source`: a JWK as JSON, or PKCS #8 as PEM or bare base64.
async function privateJwk(source: string): Promise<JsonWebKey> {
  if (source.trimStart().startsWith("{")) return JSON.parse(source);
  // Environment variables often hold line breaks as "\n".
  const body = source.replaceAll("\\n", "").replace(/-----[^-]+-----|\s/g, "");
  const der = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, ES256, true, ["sign"]);
  return crypto.subtle.exportKey("jwk", key);
}

/** Reads a P-256 private key. Tests pass or set one of their own. */
export async function loadKeys(source: string): Promise<OAuthKeys> {
  const { kty, crv, x, y, d } = await privateJwk(source);
  if (kty !== "EC" || crv !== "P-256" || !x || !y || !d)
    throw new Error("MCP_JWT_PRIVATE_KEY must be a P-256 private key");
  const publicJwk: PublicJwk = { kty, crv, x, y };
  const [privateKey, publicKey, kid, secret] = await Promise.all([
    crypto.subtle.importKey("jwk", { ...publicJwk, d }, ES256, false, ["sign"]),
    crypto.subtle.importKey("jwk", publicJwk, ES256, true, ["verify"]),
    // RFC 7638: these fields, in this order.
    sha256(JSON.stringify({ crv, kty, x, y })),
    crypto.subtle.digest("SHA-256", encoder.encode(`cal-oauth-consent:${d}`)),
  ]);
  const consentKey = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return { privateKey, publicKey, publicJwk, kid, consentKey };
}

/** An HMAC of `fields`, which can't be moved from one field to another. */
export const signFields = async ({ consentKey }: OAuthKeys, fields: readonly string[]) =>
  base64Url(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", consentKey, encoder.encode(JSON.stringify(fields))),
    ),
  );

const jsonPart = (value: object) => base64Url(encoder.encode(JSON.stringify(value)));

export async function signJwt({ privateKey, kid }: OAuthKeys, claims: object) {
  const body = `${jsonPart({ alg: "ES256", typ: "at+jwt", kid })}.${jsonPart(claims)}`;
  const signature = await crypto.subtle.sign(ES256_SIGN, privateKey, encoder.encode(body));
  return `${body}.${base64Url(new Uint8Array(signature))}`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The claims of a JWT these keys signed; undefined for anything else. Checks no claim. */
export async function verifyJwt({ publicKey, kid }: OAuthKeys, token: string) {
  const [head, body, signature, ...rest] = token.split(".");
  if (!head || !body || !signature || rest.length > 0) return undefined;
  try {
    const read = (part: string): unknown =>
      JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
    const header = read(head);
    if (!isObject(header) || header.alg !== "ES256" || header.typ !== "at+jwt") return undefined;
    if (header.kid !== kid) return undefined;
    const isSigned = await crypto.subtle.verify(
      ES256_SIGN,
      publicKey,
      fromBase64Url(signature),
      encoder.encode(`${head}.${body}`),
    );
    const claims = isSigned ? read(body) : undefined;
    return isObject(claims) ? claims : undefined;
  } catch {
    return undefined;
  }
}
