import { type ColorToken, type Palette, paletteOf, radius, type } from "@cal/theme";

/*
 * The MCP App that shows a proposal inside an assistant's chat. One self-contained page:
 * no outside origins, and every title reaches it as text, never as markup. It talks to its
 * host, and through it to this server, in JSON-RPC over postMessage (MCP Apps 2026-01-26).
 */

export const SCHEDULE_PREVIEW_URI = "ui://cal/schedule-preview";
export const UI_MIME_TYPE = "text/html;profile=mcp-app";

const USED = [
  "canvas",
  "sidebar",
  "hover",
  "grid",
  "edge",
  "edge-strong",
  "ink",
  "ink-2",
  "accent",
  "accent-solid",
  "danger",
  "success",
  "warning",
  "white",
] as const satisfies readonly ColorToken[];

const variables = (palette: Palette) =>
  USED.map((token) => `--cal-${token}:${palette[token]}`).join(";");
const size = (role: keyof typeof type) => `${type[role].size}px/${type[role].line}px`;

function styles() {
  const light = `color-scheme:light;${variables(paletteOf("daylight", "blue"))}`;
  const dark = `color-scheme:dark;${variables(paletteOf("charcoal", "blue"))}`;
  return `
:root{${light}}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${dark}}}
:root[data-theme="dark"]{${dark}}
*{box-sizing:border-box;margin:0}
body{font:${size("body")} system-ui,-apple-system,BlinkMacSystemFont,sans-serif;font-variant-numeric:tabular-nums;color:var(--cal-ink);background:var(--cal-canvas);padding:16px;overflow-wrap:anywhere}
header{display:flex;flex-wrap:wrap;align-items:center;gap:8px;justify-content:space-between}
h1{font:600 ${size("title-3")} system-ui,-apple-system,sans-serif}
h2{font:600 ${size("small")} system-ui,-apple-system,sans-serif;color:var(--cal-ink-2);margin:16px 0 4px}
.badge{font-size:${type.small.size}px;line-height:${type.small.line}px;padding:2px 8px;border:1px solid var(--cal-edge-strong);border-radius:${radius.sm}px;color:var(--cal-ink)}
.badge::before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:6px;vertical-align:1px;background:var(--cal-warning)}
.badge[data-level="full"]::before{background:var(--cal-success)}
ul{list-style:none;padding:0}
li{display:grid;grid-template-columns:64px minmax(0,1fr);gap:0 8px;padding:8px 0}
li+li{border-top:1px solid var(--cal-grid)}
.action{font-size:${type.small.size}px;color:var(--cal-ink-2)}
li[data-action="added"] .action{color:var(--cal-success)}
li[data-action="moved"] .action{color:var(--cal-accent)}
li[data-action="removed"] .action{color:var(--cal-danger)}
.name{font-weight:500}
li[data-action="removed"] .name,.old{text-decoration:line-through}
.note{font-size:${type.small.size}px;line-height:${type.small.line}px;color:var(--cal-ink-2)}
#status{margin-top:16px}
#status:empty{display:none}
#status[data-tone="error"]{color:var(--cal-danger)}
footer{margin-top:16px}
footer:empty{display:none}
button{font:500 ${size("body")} system-ui,-apple-system,sans-serif;padding:6px 12px;border:0;border-radius:${radius.md}px;background:var(--cal-accent-solid);color:var(--cal-white)}
button:focus-visible{outline:2px solid var(--cal-accent);outline-offset:2px}
button:disabled{background:var(--cal-hover);color:var(--cal-ink-2)}
`.trim();
}

/*
 * Plain JavaScript, since it is sent as is. Everything shown goes through `add`, which sets
 * textContent; there is no other way for text to reach the page.
 */
const SCRIPT = `(function () {
  "use strict";
  var host = window.parent;
  var byId = function (id) { return document.getElementById(id); };
  var pending = new Map();
  var nextId = 1;
  // Stands for the plan on screen, and is null when there is none that can be acted on.
  var current = null;
  // Known once the host answers. Stays "*" for a sandboxed host, whose origin is "null".
  var hostOrigin = "*";

  function send(message) {
    host.postMessage(Object.assign({ jsonrpc: "2.0" }, message), hostOrigin);
  }
  function request(method, params) {
    var id = nextId++;
    return new Promise(function (resolve, reject) {
      pending.set(id, { resolve: resolve, reject: reject });
      send({ id: id, method: method, params: params });
    });
  }

  function add(parent, tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    parent.appendChild(node);
    return node;
  }

  function status(text, tone) {
    var node = byId("status");
    node.textContent = text;
    node.dataset.tone = tone || "";
  }

  // Times are already in the zone the header names: read the clock off them, don't convert.
  function wall(iso, options) {
    var at = /^(\\d{4})-(\\d{2})-(\\d{2})(?:T(\\d{2}):(\\d{2}))?/.exec(String(iso));
    if (!at) return "";
    var date = new Date(Date.UTC(+at[1], at[2] - 1, +at[3], +(at[4] || 0), +(at[5] || 0)));
    return new Intl.DateTimeFormat(undefined, Object.assign({ timeZone: "UTC" }, options)).format(date);
  }
  function clock(iso) { return wall(iso, { hour: "numeric", minute: "2-digit" }); }
  function dayName(day) { return wall(day, { weekday: "long", month: "short", day: "numeric" }); }
  function span(start, end) {
    var sameDay = String(start).slice(0, 10) === String(end).slice(0, 10);
    return clock(start) + "\\u2013" + (sameDay ? clock(end) : dayName(end) + ", " + clock(end));
  }

  var COVERAGE = { full: "Full calendar", partial: "Partial (busy times)", cal_only: "Cal blocks only" };
  var ACTIONS = { added: "Added", moved: "Moved", changed: "Changed", removed: "Removed" };

  function showChange(parent, entry) {
    var item = add(parent, "li");
    var action = Object.hasOwn(ACTIONS, entry.action) ? entry.action : "changed";
    item.dataset.action = action;
    add(item, "span", ACTIONS[action], "action");
    var body = add(item, "div");
    add(body, "div", entry.title, "name");
    if (entry.start && entry.end) {
      var when = add(body, "div");
      if (entry.from) {
        var sameDay = String(entry.from.start).slice(0, 10) === String(entry.start).slice(0, 10);
        var before = span(entry.from.start, entry.from.end);
        add(when, "span", sameDay ? before : dayName(entry.from.start) + ", " + before, "old");
        add(when, "span", " \\u2192 ");
      }
      add(when, "span", span(entry.start, entry.end));
    } else if (entry.kind !== "block") {
      add(body, "div", entry.summary, "note");
    }
    (entry.details || []).forEach(function (detail) { add(body, "div", detail, "note"); });
    if (entry.reason) add(body, "div", entry.reason, "note");
  }

  function section(title) {
    var changes = byId("changes");
    add(changes, "h2", title);
    return add(changes, "ul");
  }

  // randomUUID exists only in secure contexts, which a host's frame may not be.
  function newKey() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), function (byte) {
      return byte.toString(16).padStart(2, "0");
    }).join("");
  }

  function isObject(value) { return typeof value === "object" && value !== null && !Array.isArray(value); }
  function isText(value) { return typeof value === "string"; }
  function isOptional(check, value) { return value === undefined || check(value); }
  function isList(check) {
    return function (value) { return Array.isArray(value) && value.every(check); };
  }
  function isDay(value) {
    return isText(value) && /^\\d{4}-\\d{2}-\\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
  }
  function isTime(value) {
    return isText(value) && /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}/.test(value) && !Number.isNaN(Date.parse(value));
  }
  function isSpan(value) { return isObject(value) && isTime(value.start) && isTime(value.end); }
  function isChange(entry) {
    return isObject(entry) && isText(entry.action) && Object.hasOwn(ACTIONS, entry.action) &&
      isText(entry.kind) && isText(entry.title) && isText(entry.summary) &&
      isOptional(isDay, entry.day) && isOptional(isText, entry.reason) &&
      isOptional(isList(isText), entry.details) &&
      // A block without its times, or whose day disagrees with its start, would be agreed to unseen.
      (isSpan(entry)
        ? entry.day === String(entry.start).slice(0, 10)
        : (entry.kind !== "block" && entry.start === undefined && entry.end === undefined)) &&
      (entry.action === "moved" ? isSpan(entry.from) : isOptional(isSpan, entry.from));
  }
  function isRisk(risk) {
    return isObject(risk) && isDay(risk.deadline) && Number.isFinite(risk.workMin) &&
      Number.isFinite(risk.freeMin) && isList(isText)(risk.titles);
  }
  function isUnplaced(left) {
    return isObject(left) && isText(left.title) && Number.isFinite(left.remainingMin) && isText(left.reason);
  }
  // Whether all of a proposal can be shown. One that can't is never offered to apply.
  function isProposal(data) {
    return isObject(data) && isText(data.proposalId) && /^prop_[A-Za-z0-9_-]{1,100}$/.test(data.proposalId) &&
      ["pending", "applied", "rejected", "stale", "expired"].includes(data.status) &&
      isObject(data.coverage) && isText(data.coverage.level) && Object.hasOwn(COVERAGE, data.coverage.level) &&
      isText(data.reviewTimeZone) && data.reviewTimeZone !== "" &&
      isList(isChange)(data.diff) && isList(isRisk)(data.risks) && isList(isUnplaced)(data.unplaced) &&
      typeof data.requiresLocalFinalization === "boolean" && isOptional(isText, data.deepLink);
  }

  // Nothing of an earlier plan is left to see or press.
  function clear() {
    current = null;
    byId("actions").replaceChildren();
    byId("changes").replaceChildren();
    byId("coverage").hidden = true;
    byId("zone").textContent = "";
    status("");
  }

  // What is given here has passed isProposal, and the page has been cleared.
  function show(next) {
    var level = next.coverage.level;
    var badge = byId("coverage");
    badge.hidden = false;
    badge.dataset.level = level === "full" ? "full" : "limited";
    badge.textContent = COVERAGE[level];
    byId("zone").textContent = "Times in " + next.reviewTimeZone.replaceAll("_", " ");

    var days = new Map();
    next.diff.forEach(function (entry) {
      var day = entry.day || "";
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(entry);
    });
    Array.from(days.keys())
      .sort(function (a, b) { return !a ? 1 : !b ? -1 : a < b ? -1 : 1; })
      .forEach(function (day) {
        var parent = section(day ? dayName(day) : "No date");
        days.get(day)
          .sort(function (a, b) { return String(a.start || "").localeCompare(String(b.start || "")); })
          .forEach(function (entry) { showChange(parent, entry); });
      });
    if (!days.size) add(byId("changes"), "p", "Nothing to change", "note");

    var risks = next.risks;
    var unplaced = next.unplaced;
    if (risks.length || unplaced.length) {
      var parent = section("Needs attention");
      risks.forEach(function (risk) {
        var item = add(parent, "li");
        add(item, "span", "At risk", "action");
        var body = add(item, "div");
        add(body, "div", risk.titles.join(", "), "name");
        add(body, "div", "Due " + dayName(risk.deadline) + ": " + risk.workMin + "\\u00a0min of work, " + risk.freeMin + "\\u00a0min free", "note");
      });
      unplaced.forEach(function (left) {
        var item = add(parent, "li");
        add(item, "span", "Not placed", "action");
        var body = add(item, "div");
        add(body, "div", left.title, "name");
        add(body, "div", left.remainingMin + "\\u00a0min left: " + left.reason, "note");
      });
    }
    showActions(next);
  }

  function showActions(proposal) {
    var footer = byId("actions");
    if (proposal.status === "applied") return status("Applied");
    if (proposal.status !== "pending") return status("This proposal can no longer be applied. Ask for a new one.");
    if (!proposal.diff.length) return;
    // What the buttons act on is settled here, whatever arrives later.
    var shown = { proposalId: proposal.proposalId, deepLink: proposal.deepLink || "" };
    current = shown;
    if (proposal.requiresLocalFinalization && !shown.deepLink) {
      // Made on the Mac itself, so there is nowhere else to finish it.
      status("Cal couldn't see every calendar, so these times may clash. Grant Calendar access in Cal (or macOS System Settings > Privacy & Security > Calendars), then propose again, or ask the assistant to apply them anyway.");
    } else if (proposal.requiresLocalFinalization) {
      status("Some calendars weren't visible, so Cal on your Mac needs to check these times.");
      add(footer, "button", "Open in Cal Desktop to Finalize").addEventListener("click", function () { open(shown); });
    } else {
      // One key for this plan, so pressing Apply again after a lost reply applies nothing twice.
      var key = "preview-" + newKey();
      var button = add(footer, "button", "Apply Changes");
      button.addEventListener("click", function () { apply(shown, key, button); });
    }
  }

  function apply(shown, key, button) {
    // A button already taken off the page does nothing.
    if (current !== shown) return;
    button.disabled = true;
    status("Applying\\u2026");
    request("tools/call", {
      name: "commit_proposal",
      arguments: { proposalId: shown.proposalId, idempotencyKey: key },
    }).then(function (result) {
      // Another proposal may have taken this one's place while it was applied.
      if (current !== shown) return;
      var data = result && result.structuredContent;
      if (result && result.isError) throw new Error(data && data.error && data.error.message);
      if (!isObject(data) || data.status !== "applied" || data.proposalId !== shown.proposalId)
        throw new Error("Couldn't confirm that this was applied. Try again; it won't be applied twice.");
      current = null;
      byId("actions").replaceChildren();
      status("Applied");
    }).catch(function (error) {
      if (current !== shown) return;
      button.disabled = false;
      status((error && error.message) || "Couldn't apply this. Try again, or ask the assistant to.", "error");
    });
  }

  function open(shown) {
    if (current !== shown) return;
    var link = shown.deepLink;
    var failed = "Couldn't open Cal. Open it on your Mac and ask for this plan again there.";
    if (link !== "dev.aritra.cal://proposal/" + shown.proposalId)
      return status(failed, "error");
    request("ui/open-link", { url: link }).then(function (result) {
      if (current === shown && result && result.isError) status(failed, "error");
    }).catch(function () { if (current === shown) status(failed, "error"); });
  }

  function setTheme(context) {
    var theme = context && context.theme;
    if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  }

  function receive(result) {
    clear();
    var data = result && result.structuredContent;
    if (result && result.isError)
      return status((data && data.error && data.error.message) || "Couldn't make this proposal.", "error");
    var unreadable = "Couldn't show this plan. Ask the assistant for a new one.";
    if (!isProposal(data)) return status(unreadable, "error");
    try {
      show(data);
    } catch (_error) {
      clear();
      status(unreadable, "error");
    }
  }

  window.addEventListener("message", function (event) {
    // Only the host that embeds this page may speak to it.
    if (event.source !== host || (hostOrigin !== "*" && event.origin !== hostOrigin)) return;
    var message = event.data;
    if (!message || message.jsonrpc !== "2.0") return;
    if (message.method === undefined) {
      var waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      // The first request is ui/initialize. Once it is answered, the host keeps its origin.
      if (message.id === 1 && /^(?!file:)[a-z][a-z0-9+.-]*:\\/\\/./i.test(event.origin || ""))
        hostOrigin = event.origin;
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
      return;
    }
    if (message.method === "ui/notifications/tool-result") receive(message.params);
    else if (message.method === "ui/notifications/tool-cancelled") {
      clear();
      status("Canceled");
    }
    else if (message.method === "ui/notifications/host-context-changed") setTheme(message.params);
    else if (message.id !== undefined) {
      if (message.method === "ping" || message.method === "ui/resource-teardown")
        send({ id: message.id, result: {} });
      else send({ id: message.id, error: { code: -32601, message: "Method not found" } });
    }
  });

  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "cal-schedule-preview", version: "1.0.0" },
    appCapabilities: { availableDisplayModes: ["inline"] },
  }).then(function (result) {
    setTheme(result && result.hostContext);
    send({ method: "ui/notifications/initialized", params: {} });
    if (typeof ResizeObserver === "undefined") return;
    new ResizeObserver(function () {
      var root = document.documentElement;
      send({
        method: "ui/notifications/size-changed",
        params: { width: root.scrollWidth, height: Math.ceil(document.body.getBoundingClientRect().height) },
      });
    }).observe(document.body);
  }).catch(function () { status("Couldn't connect to the assistant.", "error"); });
})();`;

let page: string | undefined;

export function schedulePreviewHtml() {
  page ??= `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Schedule preview</title>
<style>
${styles()}
</style>
</head>
<body>
<header><h1>Proposed changes</h1><span id="coverage" class="badge" hidden></span></header>
<p id="zone" class="note"></p>
<main id="changes"></main>
<p id="status" role="status">Waiting for the plan…</p>
<footer id="actions"></footer>
<script>
${SCRIPT}
</script>
</body>
</html>
`;
  return page;
}
