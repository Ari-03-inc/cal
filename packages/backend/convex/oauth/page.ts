/* The few pages of the OAuth server: no scripts, nothing from elsewhere, never in a frame. */

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? "");

const STYLE = `:root{color-scheme:light dark}
body{font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:27rem;margin:4rem auto;padding:0 1.25rem;color:#211f1c;background:#fbfaf9}
h1{font-size:1.35rem;font-weight:500;line-height:1.3;overflow-wrap:anywhere}
h2{font-size:.9rem;margin:1.5rem 0 .25rem}
p{color:#5f5a54;overflow-wrap:anywhere}
ul{margin:0;padding-left:1.1rem}
form{display:flex;justify-content:flex-end;gap:.5rem;margin-top:2rem}
button{font:inherit;padding:.4rem 1rem;border-radius:6px;border:1px solid #cfcac4;background:transparent;color:inherit}
button.primary{background:#2563c9;border-color:#2563c9;color:#fff}
@media(prefers-color-scheme:dark){body{color:#eceae7;background:#1c1b1a}p{color:#aaa49d}button{border-color:#4a4743}}`;

/** `body` is HTML: escape whatever goes in it. */
export const page = ({
  title,
  body,
  status = 200,
}: {
  title: string;
  body: string;
  status?: number;
}) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><style>${STYLE}</style><main>${body}</main></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        // No `form-action`: browsers apply it to the redirect back to the app as well.
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      },
    },
  );
