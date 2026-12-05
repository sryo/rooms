// Every error an agent can get from rooms starts with a stable code and comes with a remedy: the next
// command to run, or "none:" and why. The source scan catches a new code added without one.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { main, remedies, remedyFor, RoomsError } from "../rooms.mjs";
import { ERRORS } from "../relay.mjs";
import { browserWsUrl } from "../cdp.mjs";

const source = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const run = async (argv, rooms, tty = false) => {
  const lines = [], errors = [];
  const err = console.error; console.error = (l) => errors.push(l);
  try { return { exit: await main(argv, rooms, (l) => lines.push(l), { tty }), lines, errors }; }
  finally { console.error = err; }
};

test("every code rooms, cdp, cookies, checkpoints and the relay can raise has a remedy", () => {
  const codes = new Set(Object.keys(ERRORS));
  for (const f of ["rooms.mjs", "cdp.mjs", "cookies.mjs", "checkpoints.mjs"]) {
    const s = source(f);
    for (const m of s.matchAll(/(?:fail|RoomsError|cdpError)\(([^)]*?),/g)) for (const q of m[1].matchAll(/"([a-z_]+)"/g)) codes.add(q[1]);
    for (const m of s.matchAll(/new Error\(["`]([a-z_]+): /g)) codes.add(m[1]);
    for (const m of s.matchAll(/e\.code \?\? "([a-z_]+)"/g)) codes.add(m[1]);
  }
  assert.ok(codes.size > 40, `found only ${codes.size} codes; the scan no longer matches the sources`);
  for (const code of codes) {
    assert.ok(Object.hasOwn(remedies, code), `${code} has no remedy`);
    const r = remedyFor({ code, extra: undefined }, "work");
    assert.ok(typeof r === "string" && r.length > 8 && !/undefined/.test(r), `${code}: '${r}'`);
  }
});

test("the relay's remedies are rooms' own, for a room it can't name", () => {
  for (const [code, [, remedy]] of Object.entries(ERRORS)) assert.equal(remedy, remedies[code]("<room>"), code);
});

test("a stale token reads as token_required, whose remedy is a fresh endpoint", async () => {
  const e = await browserWsUrl("http://127.0.0.1:9300/old", async () => ({ ok: false, status: 401 })).catch((x) => x);
  assert.equal(e.code, "token_required");
  assert.equal(remedyFor(e, "work"), "rooms endpoint work");
});

test("a room whose port answers nothing reads as cdp_unreachable, not as an unexpected error", async () => {
  const e = await browserWsUrl(`http://127.0.0.1:9/${"a".repeat(48)}`, async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); }).catch((x) => x);
  assert.deepEqual([e.code, e.message], ["cdp_unreachable", "cdp_unreachable: http://127.0.0.1:9/<token>: ECONNREFUSED"]);
});

test("the CLI gives every error a code and a remedy naming the room, JSON or text; usage too", async () => {
  const j = await run(["site", "add", "work", "http://x"], { siteAdd: () => { throw new RoomsError("bad_url", "'http://x': sites must be https"); } });
  assert.deepEqual(JSON.parse(j.lines[0]), { ok: false, code: "bad_url", error: "'http://x': sites must be https", remedy: "rooms site add work https://<site>/<a page only signed-in people see>" });
  const t = await run(["set", "work", "memory=2G"], { set: () => { throw new RoomsError("room_up", "room 'work' is up"); } }, true);
  assert.deepEqual([t.exit, t.errors[0]], [1, "room_up: room 'work' is up\n  -> rooms down work, then run the same command again in a few seconds"]);
  const odd = await run(["down", "work"], { down: () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); } });
  assert.deepEqual([odd.exit, JSON.parse(odd.lines[0]).code, JSON.parse(odd.lines[0]).remedy], [1, "unexpected", remedies.unexpected()]);
  assert.equal((await run(["help"], {})).exit, 0, "the usage remedy works");
  const u = await run(["nope"], {});
  assert.deepEqual([u.exit, JSON.parse(u.lines[0]).code, JSON.parse(u.lines[0]).remedy], [2, "usage", remedies.usage()]);
});

test("a remedy that needs more than the room gets it from the error", () => {
  assert.equal(remedyFor(new RoomsError("profile_link", "x", ["/p/Cookies", "src"]), "work"), "rm /p/Cookies && rooms up src && rooms down src");
  assert.equal(remedyFor(new RoomsError("rotation_pending_corrupt", "x", "/h/run/token-pending.json"), "work"), "rm /h/run/token-pending.json && rooms rotate work");
});
