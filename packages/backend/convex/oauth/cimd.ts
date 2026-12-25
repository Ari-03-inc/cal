/*
 * Client ID Metadata Documents: a client's id is the address of a JSON document about it.
 * A stranger chooses that address and this server fetches it, so every rule here guards
 * against reaching something only the server can (SSRF). See packages/mcp-server/README.md.
 */

// Exact hosts, seen to serve the documents of Claude and ChatGPT. Convex's `fetch` can't say
// which address a name resolved to, so opening this to any host needs an egress proxy first.
const VERIFIED_HOSTS = ["claude.ai", "chatgpt.com"];
const TIMEOUT_MS = 3_000;
const MAX_BYTES = 5 * 1024;
const MAX_URL = 500;
const MAX_NAME = 80;

export interface OAuthClient {
  clientId: string;
  // What it calls itself, which proves nothing.
  name: string;
  // Who it really is.
  host: string;
  redirectUris: string[];
}

export class ClientError extends Error {
  override readonly name = "ClientError";
}

export const allowedHosts = (list = process.env.MCP_ALLOWED_CIMD_HOSTS) =>
  list
    ? list
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean)
    : VERIFIED_HOSTS;

/** The host of a client id that may be fetched. Throws `ClientError` for any other. */
export function clientHost(clientId: string, hosts = allowedHosts()) {
  const refuse = (): never => {
    throw new ClientError("This app isn't one that Cal can connect to.");
  };
  // Read from the text itself: no port, user info, fragment, or path of "/" alone.
  const [, host = "", path = ""] =
    /^https:\/\/([a-z0-9.-]+)(\/[^?#\\\s]+)(?:\?[^#\\\s]*)?$/.exec(clientId) ?? refuse();
  if (clientId.length > MAX_URL) refuse();
  const labels = host.split(".");
  const last = labels.at(-1) ?? "";
  // A name with at least two labels. No top-level domain starts with a digit; IPv4 does.
  if (labels.length < 2 || labels.includes("") || /^\d/.test(last) || last === "localhost")
    refuse();
  if (path.split("/").some((segment) => /^(\.|%2e){1,2}$/i.test(segment))) refuse();
  // Whatever a parser would change could be read as another address.
  if (!URL.canParse(clientId) || new URL(clientId).href !== clientId) refuse();
  if (!hosts.includes(host)) refuse();
  return host;
}

// The body as text, given up on as soon as it is over the limit.
async function readBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BYTES) {
      void reader.cancel().catch(() => undefined);
      throw new ClientError("The app's description is too long.");
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function fetchDocument(clientId: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(clientId, {
    redirect: "manual",
    credentials: "omit",
    headers: { Accept: "application/json" },
    signal,
  });
  // Any redirect is a failure too.
  if (response.status !== 200) throw new ClientError("The app's description couldn't be read.");
  const type = response.headers.get("Content-Type") ?? "";
  if (!/^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(type))
    throw new ClientError("The app's description isn't JSON.");
  return JSON.parse(await readBody(response));
}

// A name fit to show: one line, without characters that reorder or hide text.
const cleanName = (name: unknown, host: string) =>
  (typeof name === "string" ? name : "")
    .replace(/[\p{C}\p{Z}]+/gu, " ")
    .trim()
    .slice(0, MAX_NAME) || host;

/** Fetches and checks a client's document. Throws `ClientError`. */
export async function fetchClient(
  clientId: string,
  { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<OAuthClient> {
  const host = clientHost(clientId);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let document: unknown;
  try {
    document = await Promise.race([
      fetchDocument(clientId, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ClientError("The app's description took too long.")),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    if (error instanceof ClientError) throw error;
    throw new ClientError("The app's description couldn't be read.");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  const fields = new Map<string, unknown>(
    typeof document === "object" && document !== null ? Object.entries(document) : [],
  );
  if (fields.get("client_id") !== clientId)
    throw new ClientError("The app's description is about another app.");
  const redirectUris = fields.get("redirect_uris");
  if (!Array.isArray(redirectUris) || !redirectUris.every((uri) => typeof uri === "string"))
    throw new ClientError("The app's description has no redirect addresses.");
  return { clientId, host, name: cleanName(fields.get("client_name"), host), redirectUris };
}
