import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRooms, RoomsError, main, SOURCE_PROFILES, macKeychain } from "../rooms.mjs";
import { chromeKey, encryptCookie, decryptCookie, ROOM_KEY } from "../cookies.mjs";
import { tmpHome, fakeRuntime, fakeFetch } from "./helpers.mjs";

const SCHEMA = `CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
CREATE TABLE cookies(creation_utc INTEGER NOT NULL,host_key TEXT NOT NULL,top_frame_site_key TEXT NOT NULL,name TEXT NOT NULL,value TEXT NOT NULL,encrypted_value BLOB NOT NULL,path TEXT NOT NULL,expires_utc INTEGER NOT NULL,is_secure INTEGER NOT NULL,is_httponly INTEGER NOT NULL,last_access_utc INTEGER NOT NULL,has_expires INTEGER NOT NULL,is_persistent INTEGER NOT NULL,priority INTEGER NOT NULL,samesite INTEGER NOT NULL,source_scheme INTEGER NOT NULL,source_port INTEGER NOT NULL,last_update_utc INTEGER NOT NULL,source_type INTEGER NOT NULL,has_cross_site_ancestor INTEGER NOT NULL);
CREATE UNIQUE INDEX cookies_unique_index ON cookies(host_key, top_frame_site_key, has_cross_site_ancestor, name, path, source_scheme, source_port);`;

function cookiesDb(file, rows, key, version = 24) {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO meta VALUES ('version', ?)").run(String(version));
  const ins = db.prepare("INSERT INTO cookies VALUES (1,?,'',?,'',?,'/',99,1,1,1,1,1,1,0,2,443,1,0,0)");
  for (const [host, name, value] of rows) ins.run(host, name, encryptCookie(value, key, host, version));
  db.close();
}
const read = (file, key) => {
  const db = new DatabaseSync(file, { readOnly: true });
  const v = Number(db.prepare("SELECT value FROM meta WHERE key='version'").get().value);
  const out = db.prepare("SELECT host_key, name, encrypted_value FROM cookies ORDER BY host_key, name").all().map((r) => [r.host_key, r.name, decryptCookie(r.encrypted_value, key, r.host_key, v)]);
  db.close();
  return out;
};

function setup({ up = false, roomDb = true } = {}) {
  const home = tmpHome();
  const runtime = fakeRuntime();
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, keychain: (service) => (service === "Chrome Safe Storage" ? "mac-secret" : null) });
  const src = join(home, "src-profile", "Default", "Network");
  mkdirSync(src, { recursive: true });
  cookiesDb(join(src, "Cookies"), [
    [".b.test", "session", "gh-1"],
    ["boards.b.test", "_csrf", "gh-2"],
    [".bank.example", "auth", "never-moves"],
  ], chromeKey("mac-secret", 1003));
  return { home, runtime, rooms, srcProfile: join(home, "src-profile", "Default"), up, roomDb };
}
async function room(s, name = "work") {
  await s.rooms.init(name);
  if (s.roomDb) {
    const d = join(s.home, "profiles", name, "Default");
    mkdirSync(d, { recursive: true });
    cookiesDb(join(d, "Cookies"), [[".b.test", "session", "stale"], [".room-own.test", "x", "kept"]], ROOM_KEY);
  }
  if (s.up) await s.rooms.up(name);
}
const code = (p) => p.then(() => null, (e) => (e instanceof RoomsError ? e.code : e.message));

test("copying cookies copies only the named sites' cookies, re-encrypted for the room, and keeps the room's own", async () => {
  const s = setup();
  await room(s);
  const r = await s.rooms.copyCookies("work", { from: s.srcProfile, sites: ["b.test"] });
  assert.equal(r.copied, 2);
  assert.deepEqual(r.hosts, [".b.test", "boards.b.test"]);
  assert.deepEqual(read(join(s.home, "profiles", "work", "Default", "Cookies"), ROOM_KEY), [
    [".b.test", "session", "gh-1"],
    [".room-own.test", "x", "kept"],
    ["boards.b.test", "_csrf", "gh-2"],
  ]);
});

test("copying cookies never runs while the room is up (Chromium owns the profile)", async () => {
  const s = setup({ up: true });
  await room(s);
  assert.equal(await code(s.rooms.copyCookies("work", { from: s.srcProfile, sites: ["b.test"] })), "room_up");
});

test("copying cookies needs sites, and a room that has run once", async () => {
  const s = setup({ roomDb: false });
  await room(s);
  assert.equal(await code(s.rooms.copyCookies("work", { from: s.srcProfile, sites: [] })), "no_sites");
  assert.equal(await code(s.rooms.copyCookies("work", { from: s.srcProfile, sites: ["b.test"] })), "room_never_started");
});

test("a site name matches the domain and its subdomains, never a lookalike", async () => {
  const s = setup();
  await room(s);
  const r = await s.rooms.copyCookies("work", { from: s.srcProfile, sites: ["house.io"] });
  assert.equal(r.copied, 0);
  assert.equal(await code(s.rooms.copyCookies("work", { from: s.srcProfile, sites: ["example"] })), "bad_site");
});

test("the cookie crypto round-trips and binds the value to its host (DB version 24)", () => {
  const k = chromeKey("pw", 1003);
  const blob = encryptCookie("v", k, ".a.test", 24);
  assert.equal(blob.subarray(0, 3).toString(), "v10");
  assert.equal(decryptCookie(blob, k, ".a.test", 24), "v");
  assert.throws(() => decryptCookie(blob, k, ".b.test", 24), /host/);
  assert.equal(decryptCookie(encryptCookie("w", k, "h", 23), k, "h", 23), "w");
});

test("copying cookies preserves Chromium's microsecond timestamps outside JavaScript's safe integer range", async () => {
  const s = setup();
  await room(s);
  const source = new DatabaseSync(join(s.srcProfile, "Network", "Cookies"));
  const timestamp = 13437922944957903n;
  source.prepare("UPDATE cookies SET creation_utc = ? WHERE name = ?").run(timestamp, "session");
  source.close();
  await s.rooms.copyCookies("work", { from: s.srcProfile, sites: ["b.test"] });
  const target = new DatabaseSync(join(s.home, "profiles", "work", "Default", "Cookies"), { readOnly: true, readBigInts: true });
  assert.equal(target.prepare("SELECT creation_utc FROM cookies WHERE name = ?").get("session").creation_utc, timestamp);
  target.close();
});

test("a wrong Keychain secret leaves all room cookies unchanged", async () => {
  const s = setup();
  await room(s);
  const before = read(join(s.home, "profiles", "work", "Default", "Cookies"), ROOM_KEY);
  const wrong = createRooms({ home: s.home, runtime: s.runtime, fetch: fakeFetch(), keychain: () => "wrong-secret" });
  assert.equal(await code(wrong.copyCookies("work", { from: s.srcProfile, sites: ["b.test"] })), "copy_failed");
  assert.deepEqual(read(join(s.home, "profiles", "work", "Default", "Cookies"), ROOM_KEY), before);
});


test("copying cookies refuses a room whose cookie path runs through a link the guest could have planted", async () => {
  const s = setup();
  await s.rooms.init("work");
  const outside = join(s.home, "outside", "Default");
  mkdirSync(outside, { recursive: true });
  cookiesDb(join(outside, "Cookies"), [[".x.test", "x", "untouched"]], ROOM_KEY);
  symlinkSync(outside, join(s.home, "profiles", "work", "Default"));
  assert.equal(await code(s.rooms.copyCookies("work", { from: s.srcProfile, sites: ["b.test"] })), "profile_link");
  assert.deepEqual(read(join(outside, "Cookies"), ROOM_KEY), [[".x.test", "x", "untouched"]]);
});

test("copying cookies refuses a public suffix, which would copy every site under it", async () => {
  const s = setup();
  await room(s);
  for (const site of ["co.uk", "com.ar", "github.io", "com"]) {
    assert.equal(await code(s.rooms.copyCookies("work", { from: s.srcProfile, sites: [site] })), site === "com" ? "bad_site" : "public_suffix", site);
  }
});

// Chrome keeps one Keychain item for every channel: Canary has no "Chrome Canary Safe Storage".
test("signin --from canary reads the one Chrome Safe Storage item, by service and account", () => {
  assert.deepEqual(SOURCE_PROFILES.canary.slice(2), ["Chrome Safe Storage", "Chrome"]);
  assert.deepEqual(SOURCE_PROFILES.chrome.slice(2), ["Chrome Safe Storage", "Chrome"]);
  let argv;
  assert.equal(macKeychain("Chrome Safe Storage", "Chrome", (cmd, a) => { argv = [cmd, ...a]; return { status: 0, stdout: "s3cret\n" }; }), "s3cret");
  assert.deepEqual(argv, ["security", "find-generic-password", "-w", "-s", "Chrome Safe Storage", "-a", "Chrome"]);
});

test("a missing Keychain item says it's missing, not that the request was denied", () => {
  const code = (status) => { try { macKeychain("X Safe Storage", "X", () => ({ status, stdout: "" })); } catch (e) { return [e.code, e.message]; } };
  const [missing, says] = code(44);
  assert.equal(missing, "keychain_missing");
  assert.match(says, /X Safe Storage/);
  assert.equal(code(51)[0], "keychain_denied");
});

test("signin --from room:<name> copies a site's session from another room, even one that's up, without the Keychain", async () => {
  const s = setup();
  const rooms = createRooms({ home: s.home, runtime: s.runtime, fetch: fakeFetch(), sleep: async () => {}, keychain: () => { throw new Error("the Keychain was asked"); } });
  await room({ ...s, rooms });
  await rooms.init("signed");
  const d = join(s.home, "profiles", "signed", "Default", "Network");
  mkdirSync(d, { recursive: true });
  cookiesDb(join(d, "Cookies"), [[".b.test", "session", "from-room"], [".other.test", "x", "stays"]], ROOM_KEY);
  await rooms.up("signed");
  const r = await rooms.copyCookies("work", { from: "room:signed", sites: ["b.test"] });
  assert.equal(r.copied, 1);
  assert.deepEqual(read(join(s.home, "profiles", "work", "Default", "Cookies"), ROOM_KEY), [
    [".b.test", "session", "from-room"],
    [".room-own.test", "x", "kept"],
  ]);
  assert.equal(await code(rooms.copyCookies("work", { from: "room:work", sites: ["b.test"] })), "same_room");
  assert.equal(await code(rooms.copyCookies("work", { from: "room:nope", sites: ["b.test"] })), "room_unknown");
});

test("a source room's Cookies that is a link is never read through", async () => {
  const s = setup();
  await room(s);
  await s.rooms.init("signed");
  const d = join(s.home, "profiles", "signed", "Default", "Network");
  mkdirSync(d, { recursive: true });
  symlinkSync(join(s.srcProfile, "Network", "Cookies"), join(d, "Cookies"));
  assert.equal(await code(s.rooms.copyCookies("work", { from: "room:signed", sites: ["b.test"] })), "profile_link");
});
