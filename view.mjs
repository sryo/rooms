// The room viewer and sign-in sheet: a page on host loopback that shows a room tab's screencast and
// sends clicks, keys and text back over CDP. With `signin`, it also has a password field whose value
// goes straight to the room's focused field with Input.insertText, only while the tab's origin is
// the one the sheet was opened for. The value is never echoed, stored or logged.
import http from "node:http";
import { randomBytes } from "node:crypto";

const KEYS = { Enter: 13, Tab: 9, Backspace: 8, Escape: 27, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Delete: 46 };
const MAX_BODY = 8192;

// With `signin`, onSignedIn is called once the tab is on that site past its sign-in page: same
// origin, no `signedOut` path, no visible password field (the rule `rooms check` uses).
export async function startViewer({ wsUrl, connect, signin = null, signedOut = null, onSignedIn = null, onAbandoned = null, abandonMs = 60000, pollMs = 2000, log = () => {}, port = 0, size = "1440x900" }) {
  const cdp = await connect(wsUrl);
  const viewToken = randomBytes(16).toString("hex");
  const expected = signin ? new URL(signin).origin : null;

  // The tab to show: with a sign-in sheet, a new tab on the sign-in URL, closed with the viewer, so an
  // agent's tab on that site is never taken or judged; else the first page.
  let target = null;
  if (!signin) target = (await cdp.send("Target.getTargets")).targetInfos.find((t) => t.type === "page");
  if (!target) target = { targetId: (await cdp.send("Target.createTarget", { url: signin ?? "about:blank" })).targetId };
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });

  const clients = new Set();
  // With no viewer page open for abandonMs (the user closed it, or never opened it), the viewer ends.
  let emptySince = Date.now();
  const abandonCheck = onAbandoned && setInterval(() => {
    if (emptySince === null || Date.now() - emptySince < abandonMs) return;
    clearInterval(abandonCheck);
    onAbandoned();
  }, Math.min(5000, Math.max(5, abandonMs / 4)));
  let last = null;
  cdp.on("Page.screencastFrame", (p, sid) => {
    if (sid !== sessionId) return;
    cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }, sessionId).catch(() => {});
    last = `data: ${JSON.stringify({ data: p.data, w: p.metadata?.deviceWidth, h: p.metadata?.deviceHeight })}\n\n`;
    for (const res of clients) res.write(last);
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: Number(size.split("x")[0]), maxHeight: Number(size.split("x")[1]), everyNthFrame: 1 }, sessionId);

  let watching = null;
  if (signin && onSignedIn) {
    const pattern = signedOut ? new RegExp(signedOut, "i") : null;
    const asked = new URL(signin).href;
    let seenSignedOut = false;
    const look = "({href: location.href, origin: location.origin, pw: [...document.querySelectorAll('input[type=password]')].some((e) => e.offsetParent !== null)})";
    watching = setInterval(async () => {
      let v;
      try { v = (await cdp.send("Runtime.evaluate", { expression: look, returnByValue: true }, sessionId)).result.value; } catch { return; }
      if (!watching || !v || !/^https?:/.test(v.href)) return; // about:blank while the page loads
      const u = new URL(v.href);
      if (v.origin !== expected || v.pw || pattern?.test(u.pathname + u.search)) { seenSignedOut = true; return; }
      // A page anyone can open passes the rule signed in or out, so it counts only once the site
      // was seen signed out or sent the tab somewhere other than the URL asked for.
      if (!seenSignedOut && u.href === asked) return;
      clearInterval(watching); watching = null;
      onSignedIn(v.href);
    }, pollMs);
  }
  const origin = async () => (await cdp.send("Runtime.evaluate", { expression: "location.origin", returnByValue: true }, sessionId)).result.value;
  // The page as people read it, host and path; "" while the tab is blank or loading.
  const where = async () => {
    const { href } = (await cdp.send("Runtime.evaluate", { expression: "({href: location.href})", returnByValue: true }, sessionId)).result.value;
    try { const u = new URL(href); return /^https?:$/.test(u.protocol) ? u.host + u.pathname.replace(/\/$/, "") : ""; } catch { return ""; }
  };
  const mouse = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, sessionId);
  };
  const key = async (k) => {
    for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: KEYS[k], nativeVirtualKeyCode: KEYS[k] }, sessionId);
  };

  // A DNS-rebinding page (evil.example:<port> resolving to 127.0.0.1) is same-origin to itself, so
  // its GETs carry no Origin. Only the loopback names on the bound port pass.
  let selfOrigin, allowedHosts;
  const srv = http.createServer(async (req, res) => {
    const send = (status, body, type = "application/json") => { res.writeHead(status, { "content-type": type, "cache-control": "no-store" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
    if (!allowedHosts.has(req.headers.host?.toLowerCase())) return send(403, { error: "bad_host" });
    const prefix = `/v/${viewToken}/`;
    if (!req.url.startsWith(prefix)) return send(404, { error: "not_found" });
    const route = req.url.slice(prefix.length);
    try {
      if (req.method === "GET" && route === "") return send(200, page({ expected, where: await where().catch(() => "") }), "text/html; charset=utf-8");
      if (req.method === "GET" && route === "frames") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        clients.add(res); emptySince = null;
        if (last) res.write(last);
        req.on("close", () => { clients.delete(res); if (!clients.size) emptySince = Date.now(); });
        return;
      }
      if (req.method === "GET" && route === "origin") return send(200, { origin: await origin(), page: await where() });
      if (req.method !== "POST") return send(405, { error: "method" });
      if (req.headers.origin !== selfOrigin && req.headers.origin !== selfOrigin.replace("127.0.0.1", "localhost")) return send(403, { error: "cross_origin" });
      const body = await readJson(req);
      if (body === TOO_BIG) return send(413, { error: "too_big" });
      if (route === "input") {
        if (body.type === "click" && Number.isFinite(body.x) && Number.isFinite(body.y)) await mouse(body.x, body.y);
        else if (body.type === "text" && typeof body.text === "string") await cdp.send("Input.insertText", { text: body.text }, sessionId);
        else if (body.type === "key" && KEYS[body.key]) await key(body.key);
        else return send(400, { error: "bad_input" });
        return send(200, { ok: true });
      }
      if (route === "secret") {
        if (!expected) return send(400, { error: "not_a_signin_sheet" });
        const now = await origin();
        if (body.expect !== expected || now !== expected) { log(`rooms view: secret refused, tab is on ${now}, sheet is for ${expected}`); return send(409, { error: "origin_changed", origin: now }); }
        if (typeof body.value !== "string" || !body.value) return send(400, { error: "empty" });
        // The top frame's origin is not enough: focus inside an embedded (possibly cross-origin)
        // frame would take the text. Checked right before the insert, and the focused field must
        // have grown after it.
        const FOCUS = "(() => { const a = document.activeElement; return { origin: location.origin, framed: !!a && /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(a.tagName), len: a && typeof a.value === 'string' ? a.value.length : -1 }; })()";
        const before = (await cdp.send("Runtime.evaluate", { expression: FOCUS, returnByValue: true }, sessionId)).result.value;
        if (before.origin !== expected) return send(409, { error: "origin_changed", origin: before.origin });
        if (before.framed) { log(`rooms view: secret refused, focus is inside an embedded frame on ${expected}`); return send(409, { error: "frame_focus" }); }
        await cdp.send("Input.insertText", { text: body.value }, sessionId);
        const after = (await cdp.send("Runtime.evaluate", { expression: FOCUS, returnByValue: true }, sessionId)).result.value;
        if (!(after.len > before.len)) return send(409, { error: "not_typed" });
        log(`rooms view: sent a secret to ${now}`);
        return send(200, { ok: true });
      }
      return send(404, { error: "not_found" });
    } catch (e) {
      log(`rooms view: ${route}: ${e.message}`);
      return send(500, { error: "cdp" });
    }
  });
  srv.keepAliveTimeout = 1000;
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  selfOrigin = `http://127.0.0.1:${srv.address().port}`;
  allowedHosts = new Set([`127.0.0.1:${srv.address().port}`, `localhost:${srv.address().port}`]);
  return {
    origin: selfOrigin,
    url: `${selfOrigin}/v/${viewToken}/`,
    targetId: target.targetId,
    close: () => {
      clearInterval(watching); watching = null; clearInterval(abandonCheck);
      for (const res of clients) res.end();
      srv.closeAllConnections?.();
      srv.close();
      // The sign-in tab goes, unless it is the room's last: closing that would close the browser.
      const closeOwn = async () => {
        if (!signin) return;
        const pages = (await cdp.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page");
        if (pages.some((t) => t.targetId !== target.targetId)) await cdp.send("Target.closeTarget", { targetId: target.targetId });
      };
      return cdp.send("Page.stopScreencast", {}, sessionId).catch(() => {}).then(() => closeOwn().catch(() => {})).finally(() => cdp.close());
    },
  };
}

const TOO_BIG = Symbol("too big");
function readJson(req) {
  return new Promise((resolve) => {
    let n = 0; const chunks = [];
    req.on("data", (c) => { n += c.length; if (n <= MAX_BODY) chunks.push(c); });
    req.on("end", () => { if (n > MAX_BODY) return resolve(TOO_BIG); try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { resolve({}); } });
  });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function page({ expected, where }) {
  const site = expected ? new URL(expected).host : null;
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${site ? `Sign in to ${esc(site)}` : "Room"}</title>
<style>
:root{color-scheme:light dark;--bg:#fafafa;--card:#fff;--fg:#09090b;--muted:#71717a;--border:#e4e4e7;--ring:#a1a1aa;--btn:#18181b;--btn-fg:#fafafa;--warn:#b45309;--ok:#15803d}
@media (prefers-color-scheme:dark){:root{--bg:#09090b;--card:#111113;--fg:#fafafa;--muted:#a1a1aa;--border:#27272a;--ring:#52525b;--btn:#fafafa;--btn-fg:#18181b;--warn:#f59e0b;--ok:#4ade80}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;display:flex;flex-direction:column;height:100vh;-webkit-font-smoothing:antialiased}
header{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center;justify-content:space-between;padding:12px 16px;background:var(--card);border-bottom:1px solid var(--border)}
.where{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 280px}
.label{font-size:12px;color:var(--muted)}
#where{font-weight:600;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#where.bad{color:var(--warn)}
form{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
input{font:inherit;height:36px;width:240px;max-width:100%;padding:0 12px;border:1px solid var(--border);border-radius:8px;background:transparent;color:inherit;transition:box-shadow .15s,border-color .15s}
input::placeholder{color:var(--muted)}
button{font:inherit;font-weight:500;height:36px;padding:0 14px;border:0;border-radius:8px;background:var(--btn);color:var(--btn-fg);cursor:pointer;transition:opacity .15s}
button:hover{opacity:.9}
input:focus-visible,button:focus-visible,#screen:focus-visible{outline:none;border-color:var(--ring);box-shadow:0 0 0 3px color-mix(in srgb,var(--ring) 35%,transparent)}
#sm{font-size:12px;color:var(--muted);min-width:5em}
#sm.ok{color:var(--ok)} #sm.bad{color:var(--warn)}
.help{font-size:12px;color:var(--muted);margin:2px 0 0}
main{flex:1;display:flex;justify-content:center;align-items:flex-start;overflow:auto;padding:16px}
#screen{max-width:100%;border-radius:8px;border:1px solid var(--border);cursor:crosshair;display:none}
#state{margin:auto;color:var(--muted);text-align:center;max-width:36em}
</style>
<header>
  <div class=where><span class=label>The room's tab is on</span><span id=where aria-live=polite>${where ? esc(where) : "Loading…"}</span>
    ${expected ? `<p class=help>Sign in to ${esc(site)} in the screen below. This page closes by itself once you're in.</p>` : `<p class=help>Click and type in the screen below. Agents can't use this tab while it's open here.</p>`}</div>
  ${expected ? `<form id=sf autocomplete=off>
    <label class=label for=sv>Password or code</label>
    <input id=sv type=password placeholder="Paste it here" autocomplete=off>
    <button>Send to the field you clicked</button><span id=sm role=status aria-live=polite></span></form>` : ""}
</header>
<main><p id=state aria-live=polite>Waiting for the room's screen…</p><img id=screen tabindex=0 alt="The room's screen: click and type here"></main>
<script>
const expected = ${JSON.stringify(expected)};
const img = document.getElementById("screen"), state = document.getElementById("state"); let dev = {w:1440,h:900};
const gone = (msg) => { document.getElementById("sf")?.remove(); img.style.display = "none"; state.style.display = ""; state.textContent = msg; };
const es = new EventSource("frames");
es.onmessage = (e) => { const f = JSON.parse(e.data); img.src = "data:image/jpeg;base64," + f.data; img.style.display = "block"; state.style.display = "none"; if (f.w) dev = {w:f.w,h:f.h}; };
es.onerror = () => { es.close(); gone(expected ? "This sign-in page has closed: you're signed in, or it was stopped. Run rooms signin again if you still need to sign in." : "This viewer has closed. Run rooms view again to watch the room."); };
const post = (p, b) => fetch(p, {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify(b)});
img.addEventListener("click", (e) => { const r = img.getBoundingClientRect(); post("input", {type:"click", x: Math.round((e.clientX - r.left) * dev.w / r.width), y: Math.round((e.clientY - r.top) * dev.h / r.height)}); img.focus(); });
const special = new Set(["Enter","Tab","Backspace","Escape","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Delete"]);
img.addEventListener("keydown", (e) => { if (special.has(e.key)) { e.preventDefault(); post("input", {type:"key", key:e.key}); } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) { e.preventDefault(); post("input", {type:"text", text:e.key}); } });
img.addEventListener("paste", (e) => { const t = e.clipboardData.getData("text"); if (t) post("input", {type:"text", text:t}); });
const where = document.getElementById("where");
setInterval(async () => { try { const o = await (await fetch("origin")).json(); where.textContent = o.page || "Loading…"; where.className = expected && o.page && o.origin !== expected ? "bad" : ""; } catch {} }, 1500);
const sf = document.getElementById("sf");
if (sf) sf.addEventListener("submit", async (e) => { e.preventDefault(); const sv = document.getElementById("sv"), sm = document.getElementById("sm");
  if (!sv.value) { sm.className = "bad"; sm.textContent = "Paste it first"; return; }
  const r = await post("secret", {value: sv.value, expect: expected}); sv.value = "";
  const err = r.ok ? null : (await r.json()).error;
  sm.className = r.ok ? "ok" : "bad";
  sm.textContent = r.ok ? "Sent" : err === "origin_changed" ? "Not sent: the tab left " + ${JSON.stringify(site)} : err === "frame_focus" ? "Not sent: click the field itself first" : err === "not_typed" ? "Not sent: click a text field first" : "Not sent"; });
</script>`;
}
