#!/usr/bin/env node
// rooms: long-lived minimal Chrome rooms for perch.
// A room is one container (Apple `container`, a lightweight Linux VM) running one Chromium on one
// persistent profile, with CDP reachable on host loopback through a token relay (relay.mjs).
// The profile path is fixed per room and is created only by `init`; nothing here ever makes a
// fresh profile behind the user's back (a fresh profile is a signed-out one).

import { randomBytes, createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync, rmSync, readdirSync, openSync, readSync, fstatSync, closeSync, constants as fsc } from "node:fs";
import { homedir, tmpdir, totalmem } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectCdp, browserWsUrl } from "./cdp.mjs";
import { cloneFile as apfsClone, checkpointProfile, restoreProfile } from "./checkpoints.mjs";
import { appendEvent, readEvents } from "./events.mjs";
import { acquireFileLock, acquireFileLockSync } from "./locks.mjs";

// Every error starts with a stable code; `remedies[code]` turns it into the next step, given the
// room and `extra` (a URL, a path or another room) when the step needs one.
export class RoomsError extends Error {
  constructor(code, message, extra) { super(`${code}: ${message}`); this.code = code; this.extra = extra; }
}
const fail = (code, message, extra) => { throw new RoomsError(code, message, extra); };
// Homebrew's node lives under Cellar/<version>, which an upgrade removes; its opt/
// link follows the upgrade, so a login agent keeps starting.
export const stableNode = (p) => String(p).replace(/^(.*)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/, "$1/opt/$2/bin/node");

const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const GUEST_RELAY_PORT = 9223;
const VERSION = 1;
export const DEFAULT_SIGNED_OUT = "(^|/)(login|log-in|signin|sign-in|sign_in|auth|session/new)([/?#]|$)";
// The guest can write anything in the profile, links included, so rooms keeps its own state out of
// it: control/<name>/ is host-owned and mounted read-only at /rooms. `stop` asks the guest not to
// restart Chromium; `flags` holds extra Chromium flags, one per line.
const LEGACY_MARKERS = [".rooms-stop", ".rooms-flags"];
const HOUR = 3600000, DAY = 24 * HOUR;
// How long nothing must have used a room before it moves to a new build of the image.
const UPDATE_QUIET_MS = HOUR;
// down: how long a clean Browser.close may take, and each of the stop and the kill after it.
const CLOSE_MS = 15000, STOP_MS = 40000;
// A room with no idle setting stops after this long unused; idle=off keeps it up.
const DEFAULT_IDLE = "1h";
function chromeFlags(flags) {
  if (!Array.isArray(flags) || flags.length > 8) fail("bad_flag", "pass up to eight Chromium flags");
  for (const flag of flags) {
    if (typeof flag !== "string" || /[\r\n\x00-\x1f\x7f]/.test(flag) || flag.length > 512 || !(
      /^--user-agent=.{1,500}$/.test(flag) || /^--touch-events=(enabled|disabled)$/.test(flag) ||
      /^--force-device-scale-factor=(?:[1-4](?:\.\d{1,2})?|0\.[5-9]\d?)$/.test(flag) ||
      /^--window-size=\d{3,4},\d{3,4}$/.test(flag)
    )) fail("bad_flag", `unsupported Chromium flag '${String(flag).slice(0, 80)}'`);
  }
  return flags;
}
// The one place that spells the commands rooms tells people and agents to run, so a result's
// `remedy` stays right when a command changes.
// Keyed by command, then by error code; a remedy with no step an agent can take starts with "none:".
export const remedies = {
  signin: (name, url) => `rooms signin ${name} ${url}`,
  up: (name) => `rooms up ${name}`,
  check: (name) => `rooms check ${name}`,
  endpoint: (name) => `rooms endpoint ${name}`,
  restart: (name) => `rooms down ${name} && rooms up ${name}`,
  again: () => "run the same command again in a few seconds",
  usage: () => "rooms help lists the commands and their arguments",
  unexpected: () => "none: rooms has no step for this error; the message says what failed",
  bad_flag: (name) => `rooms flags set ${name} with up to eight of --user-agent=<ua> --touch-events=enabled|disabled --force-device-scale-factor=<0.5-4> --window-size=<w>,<h>, or rooms set ${name} device=phone|desktop`,
  keychain_missing: (name) => `rooms signin ${name} --from room:<another room> <site>, or rooms signin ${name} <url> to sign in once in the room`,
  keychain_denied: (name) => remedies.keychain_missing(name),
  runtime_error: () => `container system start, then ${remedies.again()}`,
  runtime_missing: () => "brew install container && container system start",
  bad_memory: (name) => `rooms set ${name} memory=2G`,
  bad_idle: (name) => `rooms set ${name} idle=30m`,
  bad_grow: (name) => `rooms set ${name} grow=off, or a grow at least the room's memory`,
  bad_device: (name) => `rooms set ${name} device=desktop`,
  bad_size: (name) => `rooms set ${name} size=1280x800`,
  bad_setting: (name) => `rooms set ${name} memory=<n>G grow=<n>G|off idle=<n>m|off device=phone|desktop size=<w>x<h>`,
  registry_corrupt: () => "none: ~/.rooms/rooms.json has to be fixed by hand, since moving it aside forgets every room",
  registry_version: () => "curl -fsSL https://raw.githubusercontent.com/sryo/rooms/main/install.sh | bash, to update rooms",
  registry_busy: () => remedies.again(),
  rotation_pending_corrupt: (name, file = "~/.rooms/run/token-pending.json") => `rm ${file} && rooms rotate ${name}`,
  room_unknown: (name) => `rooms status lists the rooms; rooms init ${name} makes a new one, signed out`,
  no_port: () => "none: all 100 ports are assigned; a person has to remove a room from ~/.rooms/rooms.json",
  profile_missing: (name) => `rooms snapshot list ${name}, then rooms snapshot restore ${name} <id>`,
  profile_in_use: (name) => `it is already up: ${remedies.endpoint(name)}`,
  no_memory: (name, up) => `${up?.length ? `new_tab {url, app:"room:${name}"} opens the page in ${up.join(" or ")} (an up room with its site's cookies, at ${name}'s size), with no new room; else ` : ""}rooms status, then rooms down a room nothing uses, or rooms set ${name} memory=<less>`,
  profile_newer: (name) => `rooms update && rooms up ${name}, or rooms snapshot list ${name}, then rooms snapshot restore ${name} <id>`,
  health_timeout: (name) => `rooms logs ${name}, then rooms up ${name}`,
  bad_name: () => "rooms init <name>, with lowercase letters, digits and dashes, starting with a letter",
  room_exists: (name) => `rooms up ${name}`,
  room_busy: () => remedies.again(),
  stop_failed: (name) => `container system stop; container system start; rooms down ${name}`,
  bad_args: () => "none: the call's arguments are wrong; fix the call",
  bad_url: (name) => `rooms site add ${name} https://<site>/<a page only signed-in people see>`,
  bad_pattern: (name, url) => `rooms site add ${name} ${url ?? "<https-url>"} --signed-out '<regex>'`,
  room_up: (name) => `rooms down ${name}, then ${remedies.again()}`,
  bad_checkpoint: (name) => `rooms snapshot list ${name}`,
  checkpoint_exists: (name) => `rooms snapshot save ${name} <another-id>`,
  checkpoint_missing: (name) => `rooms snapshot list ${name}`,
  checkpoint_failed: () => "none: copying the profile failed; the message says why",
  restore_failed: (name) => `none: the profile is as it was; rooms snapshot list ${name} shows the others`,
  profile_entry: () => remedies.checkpoint_failed(),
  profile_link: (name, [path = "<the link>", room = name] = []) => `rm ${path} && rooms up ${room} && rooms down ${room}`,
  room_never_started: (name) => `rooms up ${name} && rooms down ${name}`,
  same_room: (name) => `rooms signin ${name} --from room:<another room> <site>`,
  bad_source: (name) => `rooms signin ${name} --from chrome|canary|room:<name>|<absolute profile path> <site>`,
  source_profile_missing: (name, from) => from ? `rooms up ${from} && rooms down ${from}` : remedies.keychain_missing(name),
  copy_failed: (name) => `none: nothing was copied; rooms signin ${name} <url> signs in in the room instead`,
  cookie_schema: (name) => remedies.copy_failed(name),
  cookie_value: (name) => remedies.copy_failed(name),
  no_sites: (name) => `rooms signin ${name} --from chrome <site>, like github.com`,
  bad_site: (name) => remedies.no_sites(name),
  public_suffix: (name) => remedies.no_sites(name),
  room_down: (name) => remedies.up(name),
  viewer_failed: (name, log) => `rooms status ${name}, then ${remedies.again()}${log ? `; the viewer's log is ${log}` : ""}`,
  update_failed: () => "rooms update",
  build_failed: () => "none: rooms keeps the image it has, and rooms update tries the build again",
  restart_failed: (name) => `the watcher retries at retryAt; rooms status ${name} --deep says why, and rooms up ${name} tries now`,
  watch_failed: (name) => `rooms status ${name} --deep`,
  token_required: (name) => remedies.endpoint(name),
  browser_unreachable: (name) => `rooms status ${name}, then ${remedies.restart(name)}`,
  no_guard: (name) => `rooms update && ${remedies.restart(name)}`,
  cdp_unreachable: (name) => remedies.browser_unreachable(name),
  cdp_closed: (name) => `reconnect with ${remedies.endpoint(name)} --ws (rooms rotate closes connections)`,
  cdp_timeout: (name) => `rooms status ${name}, then ${remedies.again()}`,
  cdp_error: () => "none: the browser refused the call; the message says why",
  cdp_not_allowed: () => "none: rooms allows only the methods in cdp.mjs's CDP_ALLOWED",
};
// The next step for any error, by its code; an error with no known code gets the plain "none".
export const remedyFor = (e, name = "<name>") => (Object.hasOwn(remedies, e?.code) ? remedies[e.code] : remedies.unexpected)(name, e?.extra);

// A room's screen, window and viewer size, WxH: size=, else the window its device or flags set.
export const roomSize = (room) => room.size ?? ((room.flags ?? []).map((f) => /^--window-size=(\d+),(\d+)$/.exec(f)).find(Boolean)?.slice(1).join("x")) ?? "1440x900";
const SIZE_MIN = [640, 480], SIZE_MAX = [5120, 2880];

// `rooms set <name> device=…`: named sets of the flags above. Change a room's device before signing
// in, since a new user agent can sign sites out.
const DEVICES = {
  desktop: [],
  phone: ["--user-agent=Mozilla/5.0 (Linux; Android 14) Mobile", "--touch-events=enabled", "--window-size=412,915", "--force-device-scale-factor=2.63"],
};

// [folder, profile folder, Keychain service, account]. Every Chrome channel keeps its cookie key in
// the one "Chrome Safe Storage" item, account "Chrome"; there is no Canary item of its own.
export const SOURCE_PROFILES = {
  canary: ["Google", "Chrome Canary", "Chrome Safe Storage", "Chrome"],
  chrome: ["Google", "Chrome", "Chrome Safe Storage", "Chrome"],
};

// `security` exits 44 (errSecItemNotFound) at once, with no Keychain dialog, when the item is missing.
export function macKeychain(service, account, run = spawnSync) {
  const r = run("security", ["find-generic-password", "-w", "-s", service, ...(account ? ["-a", account] : [])], { encoding: "utf8", timeout: 120000, maxBuffer: 4096 });
  if (r.status === 44) fail("keychain_missing", `no Keychain item '${service}'${account ? ` for account '${account}'` : ""}; open that browser once so it creates it, then retry`);
  if (r.status !== 0 || !r.stdout) fail("keychain_denied", `could not read ${service}: the Keychain request was denied or not answered`);
  return r.stdout.replace(/\r?\n$/, "");
}

// Where `container` is. A login agent runs with launchd's PATH, which has no Homebrew, so the
// watcher would never find it by name.
export const containerBin = (env = process.env, exists = existsSync) =>
  [...String(env.PATH ?? "").split(":").filter(Boolean), "/opt/homebrew/bin", "/usr/local/bin"].map((d) => join(d, "container")).find(exists) ?? "container";

// The real runtime: Apple's `container` CLI (flags per apple/container docs/command-reference.md).
export function appleContainer(bin = containerBin()) {
  return {
    available: () => spawnSync(bin, ["--version"], { encoding: "utf8" }).status === 0,
    exec: (argv, { timeoutMs = 120000 } = {}) => { const r = spawnSync(bin, argv, { encoding: "utf8", timeout: timeoutMs }); return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") }; },
    imageVersion(image) {
      const r = spawnSync(bin, ["run", "--rm", "--entrypoint", "chromium", image, "--version"], { encoding: "utf8", timeout: 120000 });
      if (r.status !== 0) fail("runtime_error", `could not read ${image}'s Chromium version: ${r.stderr?.trim() || r.error || "unknown error"}`);
      const v = r.stdout.match(/Chromium\s+(\d+(?:\.\d+){3})/);
      if (!v) fail("runtime_error", `could not parse ${image}'s Chromium version`);
      return v[1];
    },
    // The image's index digest, and when its packages were installed: the apt layer's date, which a
    // cached rebuild keeps.
    imageInfo(image) {
      const r = spawnSync(bin, ["image", "inspect", image], { encoding: "utf8", timeout: 120000 });
      if (r.status !== 0) return null;
      const [d] = JSON.parse(r.stdout);
      const history = d.variants?.[0]?.config?.history ?? [];
      const built = history.filter((h) => /apt-get install/.test(h.created_by ?? "")).at(-1)?.created ?? d.configuration?.creationDate;
      return { digest: d.configuration?.descriptor?.digest, built };
    },
    containerImage(cname) {
      const r = spawnSync(bin, ["inspect", cname], { encoding: "utf8", timeout: 120000 });
      if (r.status !== 0) return null;
      const [d] = JSON.parse(r.stdout);
      return d?.configuration?.image?.descriptor?.digest ?? null;
    },
    build(tag, dir) {
      const r = spawnSync(bin, ["build", "--no-cache", "-t", tag, "-f", join(dir, "image", "Dockerfile"), dir], { encoding: "utf8", timeout: 1800000, maxBuffer: 64 * 1024 * 1024 });
      return { code: r.status ?? 1, stderr: r.stderr ?? String(r.error ?? "") };
    },
    tag: (from, to) => spawnSync(bin, ["image", "tag", from, to], { stdio: "ignore", timeout: 120000 }).status === 0,
    removeImage: (tag) => spawnSync(bin, ["image", "delete", tag], { stdio: "ignore", timeout: 120000 }),
    // The builder is a VM holding 2 GB while it runs, and its disk keeps every build's layers (about 1.2 GB each).
    builderDelete: () => spawnSync(bin, ["builder", "delete", "--force"], { stdio: "ignore", timeout: 120000 }),
    // Without the flag it asks on a terminal whether to install a kernel.
    start: () => spawnSync(bin, ["system", "start", "--disable-kernel-install"], { stdio: "ignore", timeout: 120000 }).status === 0,
    // The newest Chromium the image's own package index offers, or null when it can't say.
    newestChromium(image) {
      const r = spawnSync(bin, ["run", "--rm", "--user", "root", "--entrypoint", "sh", image, "-c", "apt-get update -qq && apt-cache policy chromium"], { encoding: "utf8", timeout: 120000 });
      return r.status === 0 ? r.stdout.match(/Candidate:\s*(\d+(?:\.\d+){3})/)?.[1] ?? null : null;
    },
    // The container's runtime helper is a launchd job (label as seen on container 1.6.1) that exits
    // when the container stops, however it stops.
    helperPid(cname) {
      const r = spawnSync("launchctl", ["list"], { encoding: "utf8" });
      const pid = Number((r.stdout || "").split("\n").find((l) => l.endsWith(`\tcom.apple.container.container-runtime-linux.${cname}`))?.split("\t")[0]);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    },
  };
}

const version = (s) => { const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(s ?? "").trim()); return m ? m.slice(1).map(Number) : null; };
const newer = (x, y) => { for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
// The profile's Last Version, written by the guest, so it may be a link, a pipe or anything else:
// opened without following links or blocking, and only a small regular file is read.
function profileVersion(path) {
  let fd;
  try { fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK); } catch { return null; }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(64);
    return version(buf.toString("utf8", 0, readSync(fd, buf, 0, 64, 0)));
  } catch { return null; } finally { closeSync(fd); }
}
// Whether a pid is a live process (EPERM: alive, but another user's).
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};
function mebibytes(memory) {
  const m = /^(\d+)([GM])$/.exec(memory);
  if (!m) fail("bad_memory", `memory '${memory}' must be an integer count of G or M`);
  const mib = Number(m[1]) * (m[2] === "G" ? 1024 : 1);
  if (!Number.isSafeInteger(mib) || mib < 128) fail("bad_memory", "room memory must be at least 128M");
  return mib;
}
// null for "off": the room is never stopped for being idle.
function idleMs(idle) {
  if (idle === "off") return null;
  const m = /^(\d+)([mh])$/.exec(String(idle));
  if (!m || Number(m[1]) < 1) fail("bad_idle", `idle '${idle}' must be minutes or hours, like 30m or 2h, or off`);
  return Number(m[1]) * (m[2] === "h" ? 3600000 : 60000);
}
const sizeOf = (mib) => mib % 1024 === 0 ? `${mib / 1024}G` : `${mib}M`;
const sharedMemory = (memory) => sizeOf(Math.min(2048, Math.floor(mebibytes(memory) / 2)));

// Opens blank, then navigates, so the first "complete" read can't be the blank page; then waits
// until the URL holds still across reads, which catches a script redirect to /login. A read that
// fails while the page is being replaced is a "not yet". Signed out: another origin, a login path,
// or a visible password field where it landed (a site that shows its login form in place).
async function checkSite(cdp, s, { loadMs, settleReads, sleep }) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", background: true });
  try {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const nav = await cdp.send("Page.navigate", { url: s.url }, sessionId);
    if (nav && nav.errorText) return { origin: s.origin, signedIn: false, error: nav.errorText };
    const t0 = Date.now();
    let loc = null, prev, still = 0;
    for (;;) {
      let v = null;
      try {
        v = (await cdp.send("Runtime.evaluate", { expression: "({href: location.href, origin: location.origin, ready: document.readyState, pw: [...document.querySelectorAll('input[type=password]')].some((e) => e.offsetParent !== null)})", returnByValue: true }, sessionId)).result.value;
      } catch {}
      if (v) loc = v;
      const settled = !!v && v.ready === "complete" && v.href !== "about:blank";
      still = settled && prev === v.href ? still + 1 : 0;
      prev = v ? v.href : undefined;
      if (still >= settleReads || Date.now() - t0 > loadMs) break;
      await sleep(500);
    }
    if (!loc) return { origin: s.origin, signedIn: false, error: "the page never answered" };
    const u = new URL(loc.href);
    const why = loc.origin !== s.origin ? "other_origin" : new RegExp(s.signedOut, "i").test(u.pathname + u.search) ? "login_path" : loc.pw ? "password_field" : null;
    // When the site's longest-lived cookie runs out: a session there can't outlast it.
    let expires = null;
    if (!why) try { expires = await cdp.cookieExpiry(s.origin, sessionId); } catch {}
    return { origin: s.origin, signedIn: !why, landed: loc.href, expires, ...(why && { why }) };
  } finally {
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

// While a room is up the Mac must not sleep (a sleeping Mac pauses the VM), but the display may
// sleep and the screen may lock: `caffeinate -i`, detached, its pid kept in run/<name>.awake.
// With the container's helper pid it also exits when the container does, even if `down` never runs.
// stop() checks the pid is still a caffeinate before killing it (pids are reused).
export const macAwake = {
  start(waitPid) {
    const p = spawn("caffeinate", ["-i", ...(waitPid ? ["-w", String(waitPid)] : [])], { detached: true, stdio: "ignore" });
    p.unref();
    return p.pid;
  },
  stop(pid) {
    const r = spawnSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8" });
    if (/caffeinate/.test(r.stdout || "")) { try { process.kill(pid); } catch {} }
  },
};

// A sticky exclusion (an xattr on the folder): Time Machine would otherwise keep copies of every
// room's sessions on the backup disk. Best effort; a Mac without Time Machine set up still works.
// A banner from Script Editor's sender; AppleScript strings are escaped, never interpolated raw.
const macNotify = (title, body) => {
  const q = (x) => `"${String(x).replace(/[\\"]/g, "\\$&")}"`;
  spawnSync("osascript", ["-e", `display notification ${q(body)} with title ${q(title)}`], { stdio: "ignore", timeout: 10000 });
};
// The Mac's appearance: the key is "Dark" in dark mode and absent in light.
export const macAppearance = () => (/^Dark/.test(spawnSync("defaults", ["read", "-g", "AppleInterfaceStyle"], { encoding: "utf8", timeout: 5000 }).stdout || "") ? "dark" : "light");
const timeMachineExclude = (path) => { spawnSync("tmutil", ["addexclusion", path], { stdio: "ignore", timeout: 10000 }); };

export function createRooms({
  home = process.env.ROOMS_HOME || join(homedir(), ".rooms"),
  runtime = appleContainer(),
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  image = process.env.ROOMS_IMAGE || "rooms-chrome:latest", // every room's image; :candidate and :previous sit beside it
  portBase = 9300,
  memory = "3G",
  shm = null,
  physicalMemory = totalmem(),
  now = Date.now,
  connect = (url) => connectCdp(url),
  signal = (pid, sig) => process.kill(pid, sig),
  awake = null, // the CLI passes macAwake; library users and tests hold nothing
  keychain = macKeychain,
  cloneFile = apfsClone,
  launchAgents = join(homedir(), "Library", "LaunchAgents"),
  excludeFromBackup = null, // the CLI passes timeMachineExclude
  notify = null, // the CLI passes macNotify
  appearance = null, // the CLI passes macAppearance; without it a room starts light
  buildContext = dirname(fileURLToPath(import.meta.url)),
} = {}) {
  const file = join(home, "rooms.json");
  const containerName = (name) => `rooms-${name}`;
  const heartbeatFailures = new Map();
  let serviceDown = false; // the user was told the runtime's service can't be started
  // The tabs each room's guard, or its kernel, last said it had ended, for a room too far gone to ask at down.
  const guardEnded = new Map();
  async function endedTabs(name) {
    try {
      const res = await fetch(`${endpoint(name)}/rooms/memory`, { signal: AbortSignal.timeout(1000) });
      const m = res.ok ? await res.json() : null;
      if (Number.isFinite(m?.ended)) guardEnded.set(name, m.ended + (Number.isFinite(m.oomKills) ? m.oomKills : 0));
    } catch {}
    return guardEnded.get(name) ?? 0;
  }
  // A room allowed to grow (set grow=<most>) whose guard ended a tab starts 1G larger next time.
  function grow(name, ended) {
    guardEnded.delete(name);
    if (!ended) return null;
    return withRegistryLock(() => {
      const reg = load(), room = reg.rooms[name];
      if (!room?.grow) return null;
      const now = mebibytes(room.memory ?? memory), next = Math.min(mebibytes(room.grow), now + 1024);
      if (next <= now) return null;
      const grew = { from: sizeOf(now), to: sizeOf(next), ended };
      room.memory = grew.to;
      save(reg);
      logEvent(name, "grew", grew);
      return grew;
    });
  }
  const watcherLocks = new Map();
  const agentFile = (name) => join(launchAgents, `ai.perch.rooms.${name}.plist`);

  const controlDir = (name) => join(home, "control", name);
  const stopFile = (name) => join(controlDir(name), "stop");
  const eventsFile = (name) => join(controlDir(name), "events.jsonl");
  const needsDown = (name, when) => { if (containers().get(containerName(name)) === "running") fail("room_up", `room '${name}' is up; rooms down ${name} ${when}`); };
  const logEvent = (name, event, fields) => { mkdirSync(controlDir(name), { recursive: true, mode: 0o700 }); appendEvent(eventsFile(name), event, fields); };
  // Who started the room and when; removed by down. watcher.json: the watch process keeping it up.
  const ownerFile = (name) => join(controlDir(name), "owner.json");
  const watcherFile = (name) => join(controlDir(name), "watcher.json");
  // A crashed room the watcher couldn't bring back: {failures, retryAt, error}. down removes it.
  const restartFile = (name) => join(controlDir(name), "restart.json");
  // The image build a room was moved back from, so it isn't tried again: {skip: digest}.
  const updateFile = (name) => join(controlDir(name), "update.json");
  // control/<name>/viewing/<targetId>.json: a tab the user is watching or driving in the
  // viewer, {pid, since, id}, for as long as that process lives. perch refuses it to agents.
  const viewingFile = (name, targetId) => join(controlDir(name), "viewing", `${targetId}.json`);
  const updateState = join(home, "run", "update.json");
  const imageTag = (tag) => `${image.replace(/:[^:/]*$/, "")}:${tag}`;
  // An image's Chromium version, asked once per build: asking starts a container (about 0.8 s).
  function chromiumOf(tag, digest = runtime.imageInfo?.(tag)?.digest) {
    const known = join(home, "run", "image-versions.json"), versions = readJson(known) ?? {};
    if (digest && version(versions[digest])) return versions[digest];
    const v = runtime.imageVersion(tag);
    if (digest && version(v)) writeJson(known, { ...versions, [digest]: v });
    return v;
  }
  // What the image is made from, so a change to rooms' own image files is built in too.
  const recipe = () => {
    const h = createHash("sha256");
    for (const f of ["image/Dockerfile", "image/entrypoint.sh", "image/policies.json", "relay.mjs", "guard.mjs"]) { try { h.update(f).update(readFileSync(join(buildContext, f))); } catch {} }
    return h.digest("hex").slice(0, 16);
  };
  const readJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };

  function loadRaw() {
    if (!existsSync(file)) return { version: VERSION, rooms: {} };
    let reg;
    try { reg = JSON.parse(readFileSync(file, "utf8")); } catch { fail("registry_corrupt", `${file} is not valid JSON; nothing was changed`); }
    if (reg.version !== VERSION) fail("registry_version", `${file} has version ${reg.version}, this rooms knows ${VERSION}`);
    return reg;
  }
  function load() {
    if (existsSync(join(home, "run", "token-pending.json"))) {
      const lock = acquireFileLockSync(join(home, "run", "registry.lock.sqlite"), { waitMs: 10000 });
      if (!lock) fail("registry_busy", "another rooms process is changing the registry; retry");
      try { recoverTokenRotation(); }
      finally { lock.release(); }
    }
    return loadRaw();
  }
  // Whole or not at all: a reader, the guest included, never sees half a file.
  function writeWhole(path, text) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  }
  const writeJson = (path, x) => writeWhole(path, JSON.stringify(x) + "\n");
  function save(reg) {
    writeWhole(file, JSON.stringify(reg, null, 2) + "\n");
    chmodSync(file, 0o600);
  }
  // A rotation is two file swaps. A journal makes either interrupted swap finish on the next
  // registry transaction, so rooms.json and the relay's mounted token do not stay divergent.
  const pendingTokenFile = join(home, "run", "token-pending.json");
  function recoverTokenRotation() {
    if (!existsSync(pendingTokenFile)) return;
    let pending;
    try { pending = JSON.parse(readFileSync(pendingTokenFile, "utf8")); }
    catch { fail("rotation_pending_corrupt", `${pendingTokenFile} is not valid JSON; nothing was changed`, pendingTokenFile); }
    if (!NAME.test(pending?.name ?? "") || !/^[0-9a-f]{48}$/.test(pending?.token ?? "")) fail("rotation_pending_corrupt", `${pendingTokenFile} has an invalid rotation; nothing was changed`, pendingTokenFile);
    const reg = loadRaw();
    const room = reg.rooms[pending.name] ?? fail("rotation_pending_corrupt", `${pendingTokenFile} names a missing room; nothing was changed`, pendingTokenFile);
    if (room.cdp.token !== pending.token) { room.cdp.token = pending.token; save(reg); }
    writeToken(pending.name, pending.token);
    rmSync(pendingTokenFile);
  }
  const writeToken = (name, token) => writeWhole(join(controlDir(name), "token"), token + "\n");
  async function withRegistryLock(fn) {
    const lock = await acquireFileLock(join(home, "run", "registry.lock.sqlite"), { waitMs: 10000 });
    if (!lock) fail("registry_busy", "another rooms process is changing the registry; retry");
    try { recoverTokenRotation(); return await fn(); }
    finally { lock.release(); }
  }
  // Changes one room's registry entry; nothing is saved when fn throws.
  const editRoom = (name, fn) => withRegistryLock(() => {
    const reg = load(), out = fn(reg.rooms[name] ?? fail("room_unknown", `no room '${name}'`));
    save(reg);
    return out;
  });
  function get(name) {
    const r = load().rooms[name];
    if (!r) fail("room_unknown", `no room '${name}'`);
    return r;
  }
  function freePort(reg) {
    const used = new Set(Object.values(reg.rooms).map((r) => r.cdp.port));
    for (let p = portBase; p < portBase + 100; p++) if (!used.has(p)) return p;
    fail("no_port", `ports ${portBase}-${portBase + 99} are all assigned`);
  }
  // The runtime's service doesn't come back after a reboot. Only up and the watcher pass start.
  function containers({ start = false } = {}) {
    const list = () => runtime.exec(["list", "--all", "--format", "json"]);
    let r = list();
    if (start && r.code !== 0 && /container system start/.test(r.stderr) && runtime.start?.()) r = list();
    if (r.code !== 0) fail("runtime_error", `container list: ${r.stderr.trim()}`);
    const rows = JSON.parse(r.stdout || "[]");
    // `container list --format json` rows: {configuration: {id}, status: {state: "running"|"stopped"}} (seen on 1.6.1).
    return new Map(rows.map((c) => [c.configuration?.id ?? c.id, String(c.status?.state ?? c.status ?? "").toLowerCase()]));
  }
  const idleLimit = (room) => idleMs(room.idle ?? DEFAULT_IDLE);
  // How long since a client last used an up room; undefined when it can't say.
  async function idleFor(name) {
    try {
      const res = await fetch(`${endpoint(name)}/rooms/activity`, { signal: AbortSignal.timeout(3000) });
      const idle = res.ok ? (await res.json()).idleMs : undefined;
      return Number.isFinite(idle) ? idle : undefined;
    } catch {}
  }
  // Who has one of the room's tabs in the viewer: neither an idle stop nor an image change may interrupt them.
  function heldBy(name) {
    const dir = join(controlDir(name), "viewing");
    try {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        const pid = readJson(join(dir, file))?.pid;
        if (!Number.isInteger(pid) || pid <= 0) return "unknown";
        if (alive(pid)) return "user";
      }
    } catch (e) { if (e.code !== "ENOENT") return "unknown"; }
  }
  const endpoint = (name) => { const r = get(name); return `http://${r.cdp.host}:${r.cdp.port}/${r.cdp.token}`; };
  async function probe(name) {
    const res = await fetch(`${endpoint(name)}/json/version`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

async function startRoom(name, { timeoutMs = 60000, image: override } = {}) {
    const started = now();
    const img = override ?? image;
    const room = get(name);
    if (!existsSync(room.profile)) fail("profile_missing", `${room.profile} is gone; restore it, or rooms init a new room (it starts signed out)`);
    if (!runtime.available()) fail("runtime_missing", "Apple's `container` CLI isn't installed or isn't running (brew install container; container system start)");
    const cname = containerName(name);
    const listed = containers({ start: true }), state = listed.get(cname);
    if (state === "running") fail("profile_in_use", `${cname} is already running on ${room.profile}`);
    // A room holds the memory it has touched until it stops (the VM gives none back), so a new one
    // is refused rather than let the rooms together crowd out the Mac.
    const all = load().rooms, size = (r) => r?.memory ?? memory;
    const running = [...listed].filter(([id, s]) => id.startsWith("rooms-") && s === "running").map(([id]) => all[id.slice(6)]);
    const used = running.reduce((n, r) => n + mebibytes(size(r)), 0);
    if ((used + mebibytes(size(room))) * 1048576 > 0.8 * physicalMemory) fail("no_memory", `${running.length} rooms are up using ${Math.round(used / 1024)} GB; ${name} needs ${size(room)} more, past 80% of this Mac's ${Math.round(physicalMemory / 2 ** 30)} GB; rooms up: ${running.map((r) => r?.name).filter(Boolean).join(", ")}`, running.map((r) => r?.name).filter(Boolean));
    // An older Chromium wipes a newer profile's cookie jar (Linux has no downgrade guard), so a room
    // never starts on an older major version. A patch-level drop changes no database and is logged.
    const profileAt = runtime.imageVersion ? profileVersion(join(room.profile, "Last Version")) : null;
    const info = profileAt && runtime.imageInfo ? runtime.imageInfo(img) : undefined;
    if (profileAt && info !== null) {
      let imageAt;
      try { imageAt = version(chromiumOf(img, info?.digest)); } catch (e) { logEvent(name, "version-unknown", { image: img, error: e.message }); }
      if (imageAt && newer(profileAt, imageAt)) {
        const [p, b] = [profileAt.join("."), imageAt.join(".")];
        if (profileAt[0] > imageAt[0]) fail("profile_newer", `profile ${name} was used by Chromium ${p} and image ${img} has ${b}, which would sign every site out. Build a newer one with rooms update, or go back to a checkpoint from before: rooms snapshot list ${name}, then rooms snapshot restore ${name} <id>`);
        logEvent(name, "image-older", { profile: p, image: b });
      }
    }
    if (state) runtime.exec(["delete", cname]); // a stopped leftover; the profile is on the host, so nothing is lost
    for (const m of LEGACY_MARKERS) rmSync(join(room.profile, m), { force: true }); // a link is removed, not followed
    const control = controlDir(name);
    mkdirSync(control, { recursive: true, mode: 0o700 });
    rmSync(stopFile(name), { force: true });
    const flags = chromeFlags(room.flags ?? []);
    if (flags.length) writeFileSync(join(control, "flags"), flags.join("\n") + "\n", { mode: 0o600 });
    else rmSync(join(control, "flags"), { force: true });
    // A room starts in the Mac's light or dark appearance, so pages there look as they do for
    // the user. A change while it is up applies at its next start.
    const look = appearance?.() === "dark" ? "dark" : "light";
    writeFileSync(join(control, "appearance"), look + "\n", { mode: 0o600 });
    writeFileSync(join(control, "size"), roomSize(room) + "\n", { mode: 0o600 });

    const envFile = join(home, "run", `${name}.env`);
    mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
    const downloads = join(home, "downloads", name);
    mkdirSync(downloads, { recursive: true, mode: 0o700 });
    // Rotation and start write the mounted token in the same registry transaction.
    const token = await withRegistryLock(() => {
      const current = loadRaw().rooms[name]?.cdp.token ?? fail("room_unknown", `no room '${name}'`);
      writeToken(name, current);
      return current;
    });
    writeFileSync(envFile, `ROOMS_TOKEN=${token}\n`, { mode: 0o600 });
    chmodSync(envFile, 0o600);

    const r = runtime.exec([
      "run", "--detach",
      "--name", cname,
      "--publish", `127.0.0.1:${room.cdp.port}:${GUEST_RELAY_PORT}`,
      "--volume", `${room.profile}:/profile`,
      "--volume", `${downloads}:/downloads`,
      "--mount", `type=bind,source=${control},target=/rooms,readonly`,
      // The token file is what the room's relay reads (and rereads, so rotate works); the env file
      // is for images built before it, and only exists while `container run` reads it.
      "--env-file", envFile,
      "--env", "ROOMS_TOKEN_FILE=/rooms/token",
      "--memory", size(room),
      "--shm-size", shm ?? sharedMemory(size(room)),
      "--label", `rooms.name=${name}`,
      img,
    ]);
    rmSync(envFile, { force: true });
    if (r.code !== 0) fail("runtime_error", `container run: ${r.stderr.trim()}`);

    const awakeFile = join(home, "run", `${name}.awake`);
    const holdAwake = (waitPid) => {
      if (!awake) return;
      if (existsSync(awakeFile)) awake.stop(Number(readFileSync(awakeFile, "utf8")));
      const pid = awake.start(waitPid);
      if (pid) writeFileSync(awakeFile, String(pid), { mode: 0o600 });
    };
    const t0 = Date.now();
    let last;
    for (;;) {
      let v;
      try { v = await probe(name); } catch (e) { last = e; }
      if (v) {
        heartbeatFailures.delete(name);
        holdAwake(runtime.helperPid?.(cname));
        writeFileSync(ownerFile(name), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n", { mode: 0o600 });
        logEvent(name, "up", { browser: v.Browser, ms: now() - started });
        return { name, state: "up", browser: v.Browser, port: room.cdp.port };
      }
      if (Date.now() - t0 > timeoutMs) {
        runtime.exec(["stop", cname]);
        fail("health_timeout", `no CDP from ${cname} after ${timeoutMs} ms (${last?.message}); stopped it, profile kept`);
      }
      await sleep(500);
    }
  }

  return {
    endpoint,
    async logEvent(name, event, fields) { get(name); logEvent(name, event, fields); },
    async events(name) { get(name); return readEvents(eventsFile(name)); },

    // Options other than the name are ignored on purpose: the profile path is not configurable.
    async init(name) {
      if (typeof name !== "string" || !NAME.test(name)) fail("bad_name", `'${name}': lowercase letters, digits and dashes, starting with a letter`);
      return withRegistryLock(() => {
        const reg = load();
        if (reg.rooms[name]) fail("room_exists", `room '${name}' already exists`);
        const room = {
          name,
          runtime: "apple-container",
          profile: join(home, "profiles", name),
          cdp: { host: "127.0.0.1", port: freePort(reg), token: randomBytes(24).toString("hex") },
          createdAt: new Date().toISOString(),
        };
        mkdirSync(room.profile, { recursive: true, mode: 0o700 });
        reg.rooms[name] = room;
        save(reg);
        excludeFromBackup?.(home);
        return room;
      });
    },

    // One up at a time per room. A dead process releases the SQLite lock itself.
    async up(name, opts) {
      get(name);
      const lock = await acquireFileLock(join(controlDir(name), "up.lock.sqlite"));
      if (!lock) fail("room_busy", `another rooms up is starting ${name}; wait for it`);
      try { return await startRoom(name, opts); }
      catch (e) {
        if (e.code !== "no_memory") throw e;
        await this.stopIdle().catch(() => {});
        return await startRoom(name, opts);
      }
      finally { lock.release(); }
    },

    async down(name) {
      const room = get(name);
      heartbeatFailures.delete(name);
      const cname = containerName(name);
      const state = containers().get(cname);
      const ended = state === "running" && room.grow ? await endedTabs(name) : 0;
      if (state === "running") {
        // Tell the guest supervisor that Browser.close is deliberate before sending it.
        writeWhole(stopFile(name), "");
        // Chromium writes cookies to disk lazily (~30 s); a clean Browser.close flushes them, so a
        // sign-in made just before `down` survives. Best effort: the stop below still runs.
        // A browser that doesn't answer its health check (a guest out of memory) can't be closed
        // cleanly, and one that stops answering midway doesn't hold the stop up.
        const close = async () => {
          await probe(name);
          const cdp = await connect(await browserWsUrl(endpoint(name), fetch));
          await cdp.send("Browser.close").catch(() => {});
          cdp.close();
          const t0 = Date.now();
          while (Date.now() - t0 < 5000) { try { await probe(name); } catch { break; } await sleep(250); }
        };
        let timer;
        await Promise.race([close().catch(() => {}), new Promise((r) => { timer = setTimeout(r, CLOSE_MS); })]);
        clearTimeout(timer);
        runtime.exec(["stop", "--time", "15", cname], { timeoutMs: STOP_MS });
        // A hung guest ignores the stop too. Down means the container is gone, never that it was asked.
        if (containers().get(cname) === "running") {
          runtime.exec(["kill", cname], { timeoutMs: STOP_MS });
          // A guest too far gone for the kill (seen out of memory) ends with its runtime helper,
          // the one process that holds this container's VM.
          const helper = containers().get(cname) === "running" && runtime.helperPid?.(cname);
          if (helper) {
            try { signal(helper, "SIGTERM"); } catch {}
            for (let i = 0; i < 20 && containers().get(cname) === "running"; i++) await sleep(500);
          }
          if (containers().get(cname) === "running") fail("stop_failed", `${cname} is still running after a stop, a kill and ending its runtime helper; restart the runtime (container system stop; container system start), then rooms down ${name}; profile kept`);
        }
      }
      if (state) runtime.exec(["delete", cname]);
      rmSync(ownerFile(name), { force: true });
      const awakeFile = join(home, "run", `${name}.awake`);
      if (awake && existsSync(awakeFile)) { awake.stop(Number(readFileSync(awakeFile, "utf8"))); rmSync(awakeFile, { force: true }); }
      rmSync(restartFile(name), { force: true });
      if (state) logEvent(name, "down", {});
      const grew = await grow(name, ended);
      return { name, state: "down", ...(grew && { grew }) };
    },

    // start: the watcher just began, so a room that is down comes up, unless it was stopped on purpose.
    async heartbeat(name, { after = 3, start = false } = {}) {
      const room = get(name);
      if (!Number.isInteger(after) || after < 1) fail("bad_args", "heartbeat after must be a positive integer");
      let listed;
      try { listed = containers({ start: true }); serviceDown = false; }
      catch (e) {
        if (!serviceDown) notify?.("rooms", `Apple's container service isn't running and ${name}'s watcher can't start it, so rooms stay down. It keeps trying; by hand: container system start`);
        serviceDown = true;
        throw e;
      }
      if (listed.get(containerName(name)) !== "running") {
        heartbeatFailures.delete(name);
        const pending = readJson(restartFile(name));
        if (!pending && !(start && !existsSync(stopFile(name)))) return { name, state: "down", failures: 0 };
        if (pending && now() < Date.parse(pending.retryAt)) return { name, state: "restart_failed", retryAt: pending.retryAt, error: pending.error, remedy: remedies.restart_failed(name) };
        return this.restart(name, pending);
      }
      let v;
      try { v = await probe(name); } catch {}
      if (v) {
        heartbeatFailures.delete(name);
        if (room.grow) await endedTabs(name);
        const up = { name, state: "up", browser: v.Browser, failures: 0 };
        const target = runtime.imageInfo?.(image)?.digest, runs = target && runtime.containerImage?.(containerName(name));
        const update = runs && runs !== target && readJson(updateFile(name))?.skip !== target;
        const limit = idleLimit(room);
        if (!update && !limit) return up;
        const idle = await idleFor(name), move = update && idle > UPDATE_QUIET_MS;
        if (!move && !(limit && idle > limit)) return up;
        const holder = heldBy(name);
        if (holder) return { ...up, heldBy: holder };
        if (move) return this.moveToImage(name, target);
        return this.idleDown(name, idle);
      }
      const failures = (heartbeatFailures.get(name) || 0) + 1;
      heartbeatFailures.set(name, failures);
      if (failures < after) return { name, state: "unhealthy", failures };
      logEvent(name, "crashed", { failures });
      await this.down(name);
      return this.restart(name, null);
    },

    async idleDown(name, idle) {
      await this.down(name);
      logEvent(name, "idle-down", { idleMs: idle });
      return { name, state: "stopped_idle", idleMs: idle };
    },
    // Stops the up rooms no watcher of their own looks after, once unused past their idle limit.
    async stopIdle() {
      const listed = containers(), stopped = [];
      let failed;
      for (const [name, room] of Object.entries(load().rooms)) {
        if (listed.get(containerName(name)) !== "running" || alive(readJson(watcherFile(name))?.pid)) continue;
        const limit = idleLimit(room), idle = limit ? await idleFor(name) : 0;
        if (!(idle > limit) || heldBy(name)) continue;
        try { stopped.push(await this.idleDown(name, idle)); } catch (e) { failed = e; }
      }
      if (failed) throw failed;
      return stopped;
    },

    // Moves a room onto the image's current build behind a checkpoint. If it doesn't come up, or a
    // site signed in at its last check is signed out after, the checkpoint and the previous build
    // come back, and that build isn't tried again.
    async moveToImage(name, target) {
      const room = get(name);
      const before = readEvents(eventsFile(name)).filter((e) => e.event === "check").at(-1)?.sites ?? {};
      await this.down(name);
      const id = `pre-update-${new Date(now()).toISOString().replace(/\D/g, "").slice(0, 14)}`;
      await this.checkpoint(name, id);
      let problem;
      try { await this.up(name); } catch (e) { problem = `didn't start (${e.message})`; }
      if (!problem && (room.sites ?? []).length) {
        const after = await this.check(name).catch(() => []);
        const lost = after.filter((s) => s.state === "signed_out" && before[s.origin] === "signed_in").map((s) => s.origin);
        if (lost.length) problem = `signed out of ${lost.join(", ")}`;
      }
      if (!problem) {
        logEvent(name, "updated", { image: target });
        const old = (await this.checkpoints(name)).filter((c) => c.kind === "checkpoint" && c.id.startsWith("pre-update-")).slice(0, -2);
        for (const c of old) await this.prune(name, c.id);
        return { name, state: "updated", checkpoint: id };
      }
      await this.down(name);
      await this.restore(name, id);
      writeJson(updateFile(name), { skip: target });
      logEvent(name, "update-rolled-back", { image: target, problem });
      notify?.("rooms", `${name} stayed on its previous build: the new one ${problem}`);
      const previous = imageTag("previous");
      await this.up(name, runtime.imageInfo?.(previous) ? { image: previous } : undefined);
      return { name, state: "rolled_back", problem, checkpoint: id };
    },

    // Builds the image again at most once a day, unless Debian has no newer Chromium than the image, and makes the build the image only if its Chromium
    // is newer or rooms' image files changed (never for an older Chromium); the build it replaces is
    // kept as :previous. Rooms then move over on their own.
    async update({ force = false } = {}) {
      const st = readJson(updateState) ?? {};
      if (!force && st.checkedAt && now() - Date.parse(st.checkedAt) < DAY) return { state: "not_due", checkedAt: st.checkedAt };
      const lock = await acquireFileLock(join(home, "run", "update.lock.sqlite"));
      if (!lock) return { state: "busy" };
      const record = (x) => writeFileSync(updateState, JSON.stringify({ ...st, checkedAt: new Date(now()).toISOString(), ...x }) + "\n", { mode: 0o600 });
      try {
        if (!force && st.recipe === recipe() && runtime.imageInfo?.(image)) {
          const has = chromiumOf(image), newest = runtime.newestChromium?.(image);
          if (version(newest) && version(has) && !newer(version(newest), version(has))) {
            record({ failing: null });
            return { state: "current", version: has };
          }
        }
        const candidate = imageTag("candidate");
        let r;
        try { r = runtime.build(candidate, buildContext); } finally { runtime.builderDelete?.(); }
        if (r.code !== 0) {
          const error = r.stderr.trim().split("\n").at(-1) || "build failed";
          if (!st.failing) notify?.("rooms", `couldn't build a new room image: ${error}. Rooms keep the one they have; rooms update tries again`);
          record({ failing: error });
          return { state: "build_failed", error, remedy: remedies.build_failed() };
        }
        const to = chromiumOf(candidate), from = runtime.imageInfo?.(image) ? chromiumOf(image) : null, made = recipe();
        if (version(to) && (!version(from) || newer(version(to), version(from)) || (st.recipe !== made && !newer(version(from), version(to))))) {
          if (from) runtime.tag(image, imageTag("previous"));
          runtime.tag(candidate, image);
          runtime.removeImage(candidate);
          record({ failing: null, promotedAt: new Date(now()).toISOString(), version: to, recipe: made });
          return { state: "promoted", from, to };
        }
        runtime.removeImage(candidate);
        record({ failing: null });
        return { state: "current", version: from };
      } finally { lock.release(); }
    },

    // Brings a crashed room back. On failure the next try waits twice as long (1 min up to 30), and
    // the user is told once, then again when it is back.
    async restart(name, pending) {
      const room = get(name);
      try {
        await this.up(name);
        rmSync(restartFile(name), { force: true });
        if (pending) notify?.("rooms", `${name} is back up`);
        return { name, state: "restarted", profile: room.profile, failures: 0 };
      } catch (e) {
        const failures = (pending?.failures ?? 0) + 1;
        const retryAt = new Date(now() + Math.min(30, 2 ** (failures - 1)) * 60000).toISOString();
        writeJson(restartFile(name), { failures, retryAt, error: e.message });
        logEvent(name, "restart-failed", { failures, error: e.message });
        if (failures === 1) notify?.("rooms", `${name} could not restart: ${e.message}. Retrying; rooms status ${name} --deep says more`);
        return { name, state: "restart_failed", retryAt, error: e.message, remedy: remedies.restart_failed(name) };
      }
    },

    // Each check: {id, status: pass|warn|fail|skip, severity: required|recommended|info, remedy?}.
    // ok and code are the first required check that fails, or healthy.
    async doctor(name) {
      const room = get(name);
      const checks = [];
      const add = (id, severity, status, extra = {}) => checks.push({ id, status, severity, ...extra });
      const profileOk = existsSync(room.profile);
      add("profile", "required", profileOk ? "pass" : "fail", profileOk ? {} : { detail: `${room.profile} is gone`, remedy: `rooms snapshot list ${name}` });
      const runtimeOk = runtime.available();
      add("runtime", "required", runtimeOk ? "pass" : "fail", runtimeOk ? {} : { remedy: "brew install container && container system start" });
      const running = runtimeOk && containers().get(containerName(name)) === "running";
      const pending = !running && readJson(restartFile(name));
      add("container", "required", running ? "pass" : "fail", running ? {} : { stopRequested: existsSync(stopFile(name)), ...(pending && { detail: `restart failing since ${pending.failures} tries (${pending.error}); next try ${pending.retryAt}` }), remedy: remedies.up(name) });
      let browser, cdpError;
      if (running) { try { browser = (await probe(name)).Browser; } catch (e) { cdpError = e.message; } }
      add("cdp", "required", !running ? "skip" : browser ? "pass" : "fail", cdpError ? { detail: cdpError, remedy: `rooms down ${name} && ${remedies.up(name)}` } : {});
      let protocol = 0;
      if (browser) { try { const res = await fetch(`http://${room.cdp.host}:${room.cdp.port}/health`, { signal: AbortSignal.timeout(3000) }); if (res.ok) protocol = (await res.json()).protocol ?? 0; } catch {} }
      // Chromium's security fixes reach a room only through a rebuilt image and a restart.
      const restart = `rooms down ${name} && ${remedies.up(name)}`, rebuild = `container build --no-cache -t ${image} -f image/Dockerfile . (in the rooms folder), then ${restart}`;
      const info = browser ? runtime.imageInfo?.(image) : null, runs = info && runtime.containerImage?.(containerName(name));
      // Current as of the later of the image's packages and the last build that found nothing newer.
      const upd = readJson(updateState), fresh = Math.max(info?.built ? Date.parse(info.built) : 0, upd?.checkedAt && !upd.failing ? Date.parse(upd.checkedAt) : 0);
      const days = fresh ? Math.floor((now() - fresh) / DAY) : 0;
      const stale = !browser ? null
        : protocol < 2 ? { detail: "the room runs an older image, so its device, flags and idle settings may not apply", remedy: rebuild }
        : runs && runs !== info.digest ? { detail: `the room runs an older build than ${image}`, remedy: restart }
        : upd?.failing ? { detail: `the last image build failed (${upd.failing})`, remedy: "rooms update" }
        : days >= 30 ? { detail: `${image}'s packages are ${days} days old, so Chromium may lack security fixes`, remedy: "rooms update" }
        : null;
      add("image", "recommended", !browser ? "skip" : stale ? "warn" : "pass", stale ?? {});
      // A login agent whose node is gone never starts, and launchd says nothing.
      let agentNode = null;
      try { agentNode = /<key>ProgramArguments<\/key><array><string>([^<]*)<\/string>/.exec(readFileSync(agentFile(name), "utf8"))?.[1] ?? ""; } catch {}
      const agentOk = agentNode == null || (agentNode && existsSync(agentNode.replaceAll("&amp;", "&")));
      // Nor does an agent that isn't loaded (it loads at login) restart a room that stops answering.
      const watched = alive(readJson(watcherFile(name))?.pid);
      add("autostart", "recommended", agentNode == null ? "skip" : agentOk && watched ? "pass" : "warn", !agentOk ? { detail: `its login agent runs ${agentNode}, which is gone, so it no longer starts at login`, remedy: `rooms autostart ${name} on` }
        : !watched ? { detail: "its login agent isn't running, so nothing restarts the room if its browser stops answering; it starts at the next login", remedy: `launchctl bootstrap gui/$(id -u) ${agentFile(name)}` } : {});
      const lastCheck = readEvents(eventsFile(name)).filter((e) => e.event === "check").at(-1);
      const notIn = lastCheck ? Object.entries(lastCheck.sites ?? {}).filter(([, st]) => st !== "signed_in").map(([o]) => o) : [];
      add("sites", "info", !(room.sites ?? []).length ? "skip" : !lastCheck || notIn.length ? "warn" : "pass", (room.sites ?? []).length && (!lastCheck || notIn.length) ? { detail: lastCheck ? `not signed in at the last check: ${notIn.join(", ")}` : "never checked", remedy: remedies.check(name) } : {});
      const failed = checks.find((c) => c.severity === "required" && c.status === "fail");
      const code = !failed ? "healthy" : { profile: "profile_missing", runtime: "runtime_missing", container: "room_down", cdp: "cdp_unhealthy" }[failed.id];
      return { name, ok: !failed, code, ...(browser && { browser }), ...(cdpError && { error: cdpError }), ...(failed?.id === "container" && { stopRequested: failed.stopRequested }), profile: room.profile, checks };
    },

    // Marks a room tab as the user's while they watch or drive it; returns its release, which
    // removes the mark only while it is still this one.
    async holdTab(name, targetId, pid = process.pid) {
      get(name);
      const path = viewingFile(name, targetId), mark = { pid, since: new Date().toISOString(), id: randomBytes(6).toString("hex") };
      writeJson(path, mark);
      return () => { if (readJson(path)?.id === mark.id) rmSync(path, { force: true }); };
    },

    // A new token for the room. A running room's relay rereads it from control/<name>/token and
    // closes connections made with the old one; clients reconnect with the new one from rooms.json.
    // The browser isn't restarted, so no site signs out.
    async rotate(name) {
      return withRegistryLock(() => {
        const reg = load();
        reg.rooms[name] ?? fail("room_unknown", `no room '${name}'`);
        const next = randomBytes(24).toString("hex");
        writeJson(pendingTokenFile, { name, token: next });
        recoverTokenRotation();
        logEvent(name, "token-rotated", {});
        return { name, rotated: true };
      });
    },

    // The watch process keeps its lock for its lifetime. A crash releases it automatically.
    async claimWatch(name, pid = process.pid) {
      get(name);
      const own = watcherLocks.get(name);
      if (own) return { claimed: own.pid === pid, pid: own.pid };
      const lock = await acquireFileLock(join(controlDir(name), "watch.lock.sqlite"));
      const held = readJson(watcherFile(name))?.pid;
      if (!lock) return { claimed: false, pid: held };
      try {
        writeJson(watcherFile(name), { pid, since: new Date().toISOString() });
      } catch (e) { lock.release(); throw e; }
      watcherLocks.set(name, { pid, lock });
      return { claimed: true, pid };
    },

    async autostart(name, enabled = true) {
      get(name);
      const path = agentFile(name);
      if (!enabled) { rmSync(path, { force: true }); return { name, enabled: false, path }; }
      const esc = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
      const args = [stableNode(process.execPath), fileURLToPath(import.meta.url), "watch", name, "--start"];
      const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>ai.perch.rooms.${esc(name)}</string>\n<key>ProgramArguments</key><array>${args.map((x) => `<string>${esc(x)}</string>`).join("")}</array>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n</dict></plist>\n`;
      mkdirSync(launchAgents, { recursive: true, mode: 0o700 });
      writeFileSync(path, plist, { mode: 0o600 });
      return { name, enabled: true, path };
    },

    async status(name, listed = runtime.available() ? containers() : new Map()) {
      const room = get(name);
      const state = listed.get(containerName(name));
      if (state !== "running") return { name, state: "down", profile: room.profile, remedy: remedies.up(name) };
      const watcher = readJson(watcherFile(name))?.pid;
      let v;
      // A browser that doesn't answer may be loading or short of memory, and can answer again.
      try { v = await probe(name); }
      catch (e) { return { name, state: "unhealthy", error: e.message, remedy: `it may recover: ${alive(watcher) ? "its watcher restarts it within two minutes; " : ""}check again with rooms status ${name}, or restart it now: rooms down ${name} && ${remedies.up(name)}`, profile: room.profile }; }
      // The guard's count of tabs it ended to keep the browser answering; absent on an older image.
      let memory;
      try { const res = await fetch(`${endpoint(name)}/rooms/memory`, { signal: AbortSignal.timeout(1000) }); if (res.ok) { const m = await res.json(); if (Number.isFinite(m?.totalMb)) memory = m; } } catch {}
      const owner = readJson(ownerFile(name));
      let look, size;
      try { look = readFileSync(join(controlDir(name), "appearance"), "utf8").trim(); } catch {}
      try { size = readFileSync(join(controlDir(name), "size"), "utf8").trim(); } catch {}
      return { name, state: "up", since: owner?.startedAt, owner, ...(alive(watcher) && { watcher }), browser: v.Browser, port: room.cdp.port, ...(look && { appearance: look }), ...(size && { size }), ...(memory && { memory }), profile: room.profile };
    },

    // Sites the user signs in to once; `check` tells which still are, without reading cookies:
    // it opens the site in a fresh tab and looks where it lands.
    async siteAdd(name, url, { signedOut = DEFAULT_SIGNED_OUT } = {}) {
      let origin;
      try { origin = new URL(url).origin; } catch { fail("bad_url", `'${url}' is not a URL`); }
      if (!origin.startsWith("https://")) fail("bad_url", `'${url}': sites must be https`);
      try { new RegExp(signedOut); } catch { fail("bad_pattern", `'${signedOut}' is not a regular expression`, url); }
      // check reads where the page lands, so a page anyone can open (a site's home) passes signed in
      // or out. Asked once, from the host, without cookies; a site that can't be reached isn't judged.
      let opensSignedOut = false;
      try { const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) }); opensSignedOut = r.status >= 200 && r.status < 300; } catch {}
      const sites = await editRoom(name, (room) => {
        room.sites ??= [];
        const existing = room.sites.find((s) => s.origin === origin);
        if (existing) Object.assign(existing, { url, signedOut });
        else room.sites.push({ origin, url, signedOut });
        return room.sites;
      });
      if (!opensSignedOut) return sites;
      const warning = `${url} opens without a sign-in, so rooms check can't tell signed in from signed out; add a page only signed-in people see: rooms site add ${name} ${origin}/<a page only signed-in people see>`;
      return sites.map((s) => (s.origin === origin ? { ...s, warning } : s));
    },
    async sites(name) { return get(name).sites ?? []; },

    async flagsSet(name, flags) {
      chromeFlags(flags);
      needsDown(name, "before changing flags");
      return editRoom(name, (room) => {
        room.flags = flags;
        delete room.device; delete room.size; // custom flags replace a device preset and a size
        return flags;
      });
    },
    async flags(name) { return get(name).flags ?? []; },

    // Per-room settings, used from the room's next up.
    async set(name, settings) {
      const known = {
        memory: (v) => { mebibytes(v); },
        // The most memory the room may grow to after its guard ended tabs; off: it keeps its size.
        grow: (v) => { if (v !== "off") mebibytes(v); },
        idle: (v) => { idleMs(v); },
        device: (v) => { if (!Object.hasOwn(DEVICES, v)) fail("bad_device", `device '${v}' is one of ${Object.keys(DEVICES).join(", ")}`); },
        // WxH, as loft takes it; stored as Chromium's --window-size.
        size: (v) => {
          const wh = /^(\d{3,4})x(\d{3,4})$/.exec(String(v))?.slice(1).map(Number);
          if (!wh || wh.some((n, i) => n < SIZE_MIN[i] || n > SIZE_MAX[i])) fail("bad_size", `size '${v}' must be WIDTHxHEIGHT from 640x480 to 5120x2880, like 1280x800`);
        },
      };
      for (const [k, v] of Object.entries(settings)) {
        if (!known[k]) fail("bad_setting", `unknown setting '${k}'; rooms set takes ${Object.keys(known).join(", ")}`);
        known[k](v);
      }
      get(name);
      needsDown(name, "before changing its settings");
      return editRoom(name, (room) => {
        Object.assign(room, settings);
        if (room.grow === "off") delete room.grow;
        if (room.grow && mebibytes(room.grow) < mebibytes(room.memory ?? memory)) fail("bad_grow", `grow '${room.grow}' is the most the room may grow to, so it can't be under its memory (${room.memory ?? memory})`);
        if (settings.device) { room.flags = DEVICES[settings.device]; if (!settings.size) delete room.size; }
        if (settings.size) room.flags = [...(room.flags ?? []).filter((f) => !f.startsWith("--window-size=")), `--window-size=${settings.size.replace("x", ",")}`];
        return { name, ...Object.fromEntries(Object.keys(known).filter((k) => room[k] !== undefined).map((k) => [k, room[k]])) };
      });
    },

    async checkpoint(name, id = `cp-${Date.now().toString(36)}`) {
      const room = get(name);
      needsDown(name, "first");
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) fail("bad_checkpoint", "checkpoint names use lowercase letters, digits and dashes");
      if (!existsSync(room.profile)) fail("profile_missing", `room '${name}' profile is missing`);
      try { checkpointProfile(room.profile, join(home, "checkpoints", name, id), cloneFile); }
      catch (e) { const m = /^(checkpoint_exists|profile_missing): (.*)$/.exec(String(e.message)); fail(m?.[1] ?? "checkpoint_failed", m?.[2] ?? e.message); }
      return { name, id };
    },
    // Profiles a restore replaced are listed too, so they can be found and deleted; nothing deletes
    // them on its own.
    async checkpoints(name) {
      get(name);
      const dirs = (path, kind) => existsSync(path) ? readdirSync(path, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => ({ id: x.name, kind })).sort((a, b) => a.id.localeCompare(b.id)) : [];
      return [...dirs(join(home, "checkpoints", name), "checkpoint"), ...dirs(join(home, "replaced", name), "replaced")];
    },
    async restore(name, id) {
      const room = get(name);
      needsDown(name, "first");
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) fail("bad_checkpoint", "name a checkpoint to restore");
      let previous;
      try { previous = restoreProfile(room.profile, join(home, "checkpoints", name, id), join(home, "replaced", name), cloneFile); }
      catch (e) { const m = /^(checkpoint_missing|profile_missing): (.*)$/.exec(String(e.message)); fail(m?.[1] ?? "restore_failed", m?.[2] ?? e.message); }
      return { name, id, previous };
    },
    async prune(name, id) {
      get(name);
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) fail("bad_checkpoint", "name a checkpoint to prune");
      const path = [join(home, "checkpoints", name, id), join(home, "replaced", name, id)].find((p) => existsSync(p));
      if (!path) fail("checkpoint_missing", `checkpoint '${id}' does not exist`);
      rmSync(path, { recursive: true });
      return { name, id, pruned: true };
    },

    async copyCookies(name, { from, sites } = {}) {
      const { siteNames, cookieFile, copyCookies, ROOM_KEY } = await import("./cookies.mjs");
      let selected;
      try { selected = siteNames(sites); }
      catch (e) { const [code, message] = String(e.message).split(": "); fail(code, message); }
      const room = get(name);
      needsDown(name, "before signin --from");
      const roomProfile = join(room.profile, "Default");
      // The guest could have swapped any of these for a link; the host would then read or write elsewhere.
      const refuseLinks = (profile, use, which, extra) => {
        for (const p of [profile, join(profile, "Network"), join(profile, "Network", "Cookies"), join(profile, "Cookies")]) {
          if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) fail("profile_link", `${p} is a link; rooms won't ${use} through it. Remove it and start and stop ${which} once`, [p, ...extra]);
        }
      };
      refuseLinks(roomProfile, "write", "the room", []);
      if (!cookieFile(roomProfile)) fail("room_never_started", `room '${name}' has no Cookies database; start and stop it once`);
      // room:<name>: another room, which may be up (its database is read through a snapshot). Its
      // cookies use the room Chromium's fixed key, so no Keychain; its guest could have made links.
      const sourceRoom = typeof from === "string" && from.startsWith("room:") ? from.slice(5) : null;
      if (sourceRoom === name) fail("same_room", `room '${name}' can't copy from itself; name another room`);
      const alias = SOURCE_PROFILES[from];
      const sourceProfile = sourceRoom ? join(get(sourceRoom).profile, "Default") : alias ? join(homedir(), "Library", "Application Support", alias[0], alias[1], "Default") : from;
      if (typeof sourceProfile !== "string" || !isAbsolute(sourceProfile)) fail("bad_source", "--from must be canary, chrome, room:<name>, or an absolute profile path");
      if (sourceRoom) refuseLinks(sourceProfile, "read", `room '${sourceRoom}'`, [sourceRoom]);
      if (!cookieFile(sourceProfile)) fail("source_profile_missing", `no Cookies database in ${sourceProfile}${sourceRoom ? `; start and stop room '${sourceRoom}' once` : ""}`, sourceRoom);
      const secret = sourceRoom ? null : keychain(alias?.[2] ?? "Chrome Safe Storage", alias?.[3] ?? "Chrome");
      if (!sourceRoom && (typeof secret !== "string" || !secret)) fail("keychain_denied", "the Chrome Safe Storage secret was not available");
      try {
        const r = await copyCookies({ sourceProfile, roomProfile, sites: selected, ...(sourceRoom ? { sourceKey: ROOM_KEY } : { password: secret }) });
        logEvent(name, "signin.import", { from: sourceRoom ? `room:${sourceRoom}` : alias ? from : "profile", sites: selected, copied: r.copied });
        return r;
      }
      catch (e) {
        const [code, ...rest] = String(e.message).split(": ");
        if (/^[a-z_]+$/.test(code) && rest.length) fail(code, rest.join(": "));
        fail("copy_failed", `cookie transfer failed (${e.message}); the room profile was not partially updated`);
      }
    },

    async check(name, { loadMs = 20000, settleReads = 3 } = {}) {
      const room = get(name);
      const st = await this.status(name);
      if (st.state !== "up") fail("room_down", `room '${name}' is ${st.state}; ${remedies.up(name)}`);
      const cdp = await connect(await browserWsUrl(endpoint(name), fetch));
      try {
        const out = [];
        for (const s of room.sites ?? []) {
          // Each site on its own: one that fails to load or keeps dropping its page is signed out
          // with an error, and the others are still checked.
          let r;
          try { r = await checkSite(cdp, s, { loadMs, settleReads, sleep }); }
          catch (e) { r = { origin: s.origin, signedIn: false, error: e.message }; }
          // A site that couldn't be checked is unknown, not signed out: signing in again won't help.
          const state = r.signedIn ? "signed_in" : r.error ? "unknown" : "signed_out";
          out.push({ ...r, state, ...(state === "signed_out" && { remedy: remedies.signin(name, s.url) }), ...(state === "unknown" && { remedy: remedies.check(name) }) });
        }
        logEvent(name, "check", { sites: Object.fromEntries(out.map((s) => [s.origin, s.state])) });
        return out;
      } finally { cdp.close(); }
    },

    async list() {
      const listed = runtime.available() ? containers() : new Map();
      return Promise.all(Object.keys(load().rooms).sort().map((n) => this.status(n, listed)));
    },
  };
}

// ---------- CLI ----------
const USAGE = `usage: rooms init <name> | up <name> | down <name>
       rooms status [<name>] [--deep]        every room, or one (exit 3 unless up); --deep checks why
       rooms signin <name> <url>             watch and drive the room, with a sign-in sheet for the site
       rooms signin <name> --from chrome|canary|room:<name>|<profile-path> <site>...   copy those sites' sessions
       rooms view <name> [--no-open]         watch and drive the room
       rooms site add <name> <https-url> [--signed-out <regex>] | site list <name>
       rooms check <name>                    which sites are still signed in (exit 1 if any isn't)
       rooms set <name> memory=4G grow=6G|off idle=30m|off device=phone|desktop size=1280x800   used from the next up;
                                             grow: a room that ran out of memory starts 1G larger, up to that much;
                                             idle stops a room nothing has used for that long (default 1h,
                                             off keeps it up); its tabs come back
       rooms snapshot save|list|restore|delete <name> [<id>]   a stopped room's profile
       rooms autostart <name> on|off         start it at login; restart it if its browser stops answering, and
                                             move it to each new Chromium once nothing has used it for an hour
       rooms update                          build the image now; autostarted rooms do it once a day
       rooms endpoint <name> [--ws]          CDP endpoint with its token (http, or the browser ws URL)
       rooms rotate <name>                   a new token; the room keeps running and stays signed in
       rooms logs <name> [--follow] [--until <event>]   what happened to the room
       rooms logs <name> --up-ms [<n>]       median ms from up to CDP over the last n ups (10)
       rooms flags set <name> <flag>... | flags list <name>   custom Chromium flags instead of a device
Output is JSON when piped or with --json. Older names still work: list, doctor, checkpoint(s),
restore, prune, watch, view --signin.`;
// Tells, once per look, whether the code on disk is newer than what this process started with, has
// held still since the last look, and runs.
export function newCode(dir = dirname(fileURLToPath(import.meta.url))) {
  const stamp = () => readdirSync(dir).filter((f) => f.endsWith(".mjs")).map((f) => `${f}:${lstatSync(join(dir, f)).mtimeMs}`).join();
  const loaded = stamp();
  let seen = loaded;
  return () => {
    let at;
    try { at = stamp(); } catch { return false; } // a pull is replacing files
    const settled = at !== loaded && at === seen;
    seen = at;
    return settled && spawnSync(process.execPath, [join(dir, "rooms.mjs"), "help"], { stdio: "ignore", timeout: 10000 }).status === 0;
  };
}
const opt = (argv, f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
export async function main(argv, rooms = createRooms({ awake: macAwake, excludeFromBackup: timeMachineExclude, notify: macNotify, appearance: macAppearance }), out = console.log, {
  tty = process.stdout.isTTY,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  viewer = async (name, opts) => (await import("./view.mjs")).startViewer({ wsUrl: await browserWsUrl(rooms.endpoint(name)), connect: (u) => connectCdp(u), size: (await rooms.status(name)).size, ...opts }),
  // SIGHUP too: a terminal that closes ends the viewer cleanly instead of killing it mid-handoff.
  untilClosed = () => new Promise((r) => {
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
    const on = () => { for (const s of signals) process.off(s, on); r(); };
    for (const s of signals) process.on(s, on);
  }),
  detach = null, // the CLI passes detachViewer, so a terminal is never held by a viewer
} = {}) {
  const json = argv.includes("--json") || !tty;
  argv = argv.filter((a) => a !== "--json");
  const [cmd, name] = argv;
  // A record per line for people: its name and state first, then key=value.
  const line = (x) => {
    if (x === null || typeof x !== "object") return String(x);
    const { name: n, state, code, ...rest } = x;
    return [n, state ?? code, ...Object.entries(rest).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)].filter((v) => v !== undefined).join("  ");
  };
  const report = (d) => {
    if (json) return out(JSON.stringify(d));
    out(`${d.name}  ${d.code}`);
    for (const c of d.checks ?? []) out(`  ${c.status === "pass" ? "pass" : c.status.toUpperCase()}  ${c.id}${c.detail ? `  (${c.detail})` : ""}${c.remedy ? `  -> ${c.remedy}` : ""}`);
  };
  const print = (x) => { if (json) out(JSON.stringify(x)); else for (const r of Array.isArray(x) ? x : [x]) out(line(r)); };
  const usage = () => { out(json ? JSON.stringify({ ok: false, code: "usage", error: "unknown command or missing arguments", remedy: remedies.usage(), usage: USAGE }) : USAGE); return 2; };
  // Watch and drive the room in the default browser until Ctrl-C; with a URL, a sign-in sheet for it,
  // which returns by itself once the site is signed in. The user holds the shown tab meanwhile
  // (agents get tab_held), and the event log brackets it with handoff.started and handoff.ended.
  async function view(name, signin, noOpen) {
    const st = await rooms.status(name);
    if (st.state !== "up") throw new RoomsError("room_down", `room '${name}' is ${st.state}; ${remedies.up(name)}`);
    if (detach && !argv.includes("--foreground")) {
      out(await detach([...argv, "--foreground"]));
      if (!json) out(signin ? "The sign-in page runs in the background: it closes by itself once you're signed in, or a minute after you close it." : "The viewer runs in the background: it closes a minute after you close its page.");
      return 0;
    }
    const origin = signin ? new URL(signin).origin : undefined;
    const site = signin ? (await rooms.sites(name)).find((s) => s.origin === origin) : undefined;
    // Protect startup before a tab exists. Only the first completion wins, even during startup.
    const done = Promise.withResolvers();
    let v, tab, reason, release = await rooms.holdTab(name, `starting-${randomBytes(6).toString("hex")}`);
    const end = why => { reason ??= why; done.resolve(); };
    try {
      v = await viewer(name, { signin: signin ?? null, signedOut: site?.signedOut ?? DEFAULT_SIGNED_OUT, onSignedIn: () => end("signed_in"), onAbandoned: () => end("abandoned"), log: (m) => console.error(m) });
      const starting = release;
      release = await rooms.holdTab(name, v.targetId);
      starting();
      tab = `room:${name}:${v.targetId}`;
      await rooms.logEvent(name, "handoff.started", { tab, reason: signin ? "signin" : "view", ...(origin && { origin }) });
      if (!reason) {
        out(v.url);
        if (!noOpen) spawnSync("open", [v.url]);
        untilClosed().then(() => end("closed"), done.reject);
      }
      await done.promise;
    } finally {
      release();
      try { if (tab) await rooms.logEvent(name, "handoff.ended", { tab, reason: reason ?? "closed", ...(origin && { origin }) }); }
      finally { await v?.close(); }
    }
    if (reason === "signed_in") console.error(`Signed in to ${origin}; the sign-in sheet closed.`);
    return 0;
  }
  try {
    switch (cmd) {
      case "site": {
        const [, sub, room, url] = argv;
        if (sub === "add") { const s = await rooms.siteAdd(room, url, opt(argv, "--signed-out") ? { signedOut: opt(argv, "--signed-out") } : {}); print(s); return 0; }
        if (sub === "list") { print(await rooms.sites(room)); return 0; }
        return usage();
      }
      case "set": {
        const settings = Object.fromEntries(argv.slice(2).map((kv) => { const i = kv.indexOf("="); return i > 0 ? [kv.slice(0, i), kv.slice(i + 1)] : [kv, undefined]; }));
        if (!Object.keys(settings).length) return usage();
        print(await rooms.set(name, settings)); return 0;
      }
      case "flags": {
        const [, sub, room, ...flags] = argv;
        if (sub === "set") { print(await rooms.flagsSet(room, flags)); return 0; }
        if (sub === "list") { print(await rooms.flags(room)); return 0; }
        return usage();
      }
      case "check": {
        const r = await rooms.check(name);
        if (json) print(r);
        else for (const s of r) out(`${{ signed_in: "signed in ", signed_out: "SIGNED OUT", unknown: "UNKNOWN   " }[s.state]} ${s.origin}${s.signedIn && s.expires ? `  until ${s.expires.slice(0, 10)}` : ""}${s.remedy ? `  -> ${s.remedy}` : ""}`);
        return r.every((s) => s.signedIn) ? 0 : 1;
      }
      case "signin": {
        if (!argv.includes("--from")) return await view(name, argv[2], argv.includes("--no-open"));
        const sites = argv.slice(2).filter((a, i, all) => a !== "--from" && all[i - 1] !== "--from").flatMap((s) => s.split(",")).filter(Boolean);
        const copied = { ...await rooms.copyCookies(name, { from: opt(argv, "--from"), sites }), copiedOnly: "cookies" };
        if (!json) out(`Copied ${copied.copied} cookies${copied.hosts ? ` for ${copied.hosts.join(", ")}` : ""}. Cookies only: passwords, local storage and other site data stay in the browser.`);
        // With sites to check, find out now which ones the cookies didn't sign in.
        if (!(await rooms.sites(name)).length) {
          if (json) print(copied); else out(`Next: ${remedies.up(name)}; rooms site add ${name} <https-url>; rooms check ${name}`);
          return 0;
        }
        await rooms.up(name);
        const checked = await rooms.check(name);
        const missing = checked.filter((s) => s.state !== "signed_in");
        if (json) print({ ...copied, check: checked });
        else if (!missing.length) out("Every site is signed in.");
        else for (const s of missing) out(`${s.state === "unknown" ? "couldn't check" : "still needs a sign-in"}: ${s.origin}  -> ${s.remedy}`);
        return missing.length ? 1 : 0;
      }
      case "snapshot": {
        const [, sub, room, id] = argv;
        const call = { save: "checkpoint", list: "checkpoints", restore: "restore", delete: "prune" }[sub];
        if (!call) return usage();
        print(await (call === "checkpoints" ? rooms.checkpoints(room) : rooms[call](room, id))); return 0;
      }
      // Older names for snapshot save|list|restore|delete.
      case "checkpoint": print(await rooms.checkpoint(name, argv[2])); return 0;
      case "checkpoints": print(await rooms.checkpoints(name)); return 0;
      case "restore": print(await rooms.restore(name, argv[2])); return 0;
      case "prune": print(await rooms.prune(name, argv[2])); return 0;
      // doctor is the older name for status --deep.
      case "doctor": { const d = await rooms.doctor(name); report(d); return d.ok ? 0 : 1; }
      case "autostart": {
        const enabled = { on: true, off: false, "--remove": false, undefined: true }[argv[2]];
        if (enabled === undefined) return usage();
        print(await rooms.autostart(name, enabled)); return 0;
      }
      case "watch": {
        const claim = await rooms.claimWatch(name);
        if (!claim.claimed) { print({ name, state: "watched", by: claim.pid }); return 0; }
        let start = argv.includes("--start");
        const changed = start ? newCode() : () => false;
        let stopped = false, last = null;
        const stop = () => { stopped = true; };
        process.once("SIGINT", stop); process.once("SIGTERM", stop);
        try {
          while (!stopped) {
            const beat = async (code, f) => {
              try { return await f(); }
              catch (e) { print({ name, state: "error", code: e.code ?? code, error: e.message, remedy: remedyFor({ code, ...e }, name) }); }
            };
            const r = await beat("watch_failed", () => rooms.heartbeat(name, { start }));
            if (r && (r.state !== last || r.state === "restarted")) print(r);
            last = r?.state ?? "error";
            if (r) {
              start = false;
              for (const x of (await beat("watch_failed", () => rooms.stopIdle())) ?? []) print(x);
              const u = await beat("update_failed", () => rooms.update());
              if (u?.state === "promoted" || u?.state === "build_failed") print(u);
            }
            // launchd starts the watcher again, on the new code.
            if (last !== "unhealthy" && changed()) { print({ name, state: "reloading" }); return 0; }
            if (!stopped) await new Promise((resolve) => {
              const done = () => { clearTimeout(timer); process.off("SIGINT", done); process.off("SIGTERM", done); resolve(); };
              const timer = setTimeout(done, 30000);
              process.once("SIGINT", done); process.once("SIGTERM", done);
            });
          }
        } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
        return 0;
      }
      case "view": return await view(name, opt(argv, "--signin"), argv.includes("--no-open"));
      case "init": {
        const r = await rooms.init(name);
        if (json) print({ name: r.name, profile: r.profile, port: r.cdp.port });
        else out(`room ${r.name}: profile ${r.profile}, CDP 127.0.0.1:${r.cdp.port}. Next: ${remedies.up(r.name)}`);
        return 0;
      }
      case "up": print(await rooms.up(name)); return 0;
      case "update": print(await rooms.update({ force: true })); return 0;
      case "down": print(await rooms.down(name)); return 0;
      case "status": {
        if (!name || name.startsWith("--")) { print(await rooms.list()); return 0; }
        if (argv.includes("--deep")) { const d = await rooms.doctor(name); report(d); return d.ok ? 0 : 1; }
        const s = await rooms.status(name);
        print(s);
        return s.state === "up" ? 0 : 3;
      }
      case "list": print(await rooms.list()); return 0; // older name for status
      case "rotate": print(await rooms.rotate(name)); return 0;
      case "logs": {
        // --follow prints new events as they come; --until <event> also stops at the first such
        // event logged after the command started, so an agent can wait for, say, handoff.ended.
        // New events are found after the last one printed, which survives the log's rotation.
        if (argv.includes("--up-ms")) {
          const n = Number(opt(argv, "--up-ms")) || 10;
          const ms = (await rooms.events(name)).filter((e) => e.event === "up" && typeof e.ms === "number").slice(-n).map((e) => e.ms).sort((a, b) => a - b);
          const mid = ms.length >> 1;
          print({ name, ups: ms.length, medianMs: ms.length ? (ms.length % 2 ? ms[mid] : (ms[mid - 1] + ms[mid]) / 2) : null });
          return 0;
        }
        const until = opt(argv, "--until");
        let last = null, first = true, stop = false;
        const onSignal = () => { stop = true; };
        process.once("SIGINT", onSignal);
        try {
          for (;;) {
            const events = await rooms.events(name);
            const keys = events.map((e) => JSON.stringify(e));
            const from = last === null ? 0 : keys.lastIndexOf(last) + 1;
            for (const e of events.slice(from)) { print(e); if (until && !first && e.event === until) return 0; }
            if (keys.length) last = keys.at(-1);
            first = false;
            if (!argv.includes("--follow") || stop) return 0;
            await sleep(1000);
          }
        } finally { process.off("SIGINT", onSignal); }
      }
      case "endpoint": out(argv.includes("--ws") ? await browserWsUrl(rooms.endpoint(name)) : rooms.endpoint(name)); return 0;
      case "help": out(USAGE); return 0;
      default: return usage();
    }
  } catch (e) {
    // The room the failed command named, so the remedy names it too.
    const room = ["site", "flags", "snapshot"].includes(cmd) ? argv[2] : name;
    const code = /^[a-z_]+$/.test(e?.code ?? "") ? e.code : "unexpected";
    const message = String(e?.message ?? e).replace(`${code}: `, "");
    if (json) out(JSON.stringify({ ok: false, code, error: message, remedy: remedyFor({ ...e, code }, room) }));
    else console.error(`${code}: ${message}\n  -> ${remedyFor({ ...e, code }, room)}`);
    return 1;
  }
}

// A viewer in its own session, so it outlives the terminal that asked for it and leaves that terminal
// free: it runs `rooms <argv>` in the foreground, and its first stdout line is the viewer's URL.
export function detachViewer(argv, { script = fileURLToPath(import.meta.url), timeoutMs = 30000 } = {}) {
  const log = join(tmpdir(), `rooms-viewer-${process.getuid?.() ?? "user"}.log`);
  const fd = openSync(log, "a", 0o600);
  const child = spawn(process.execPath, [script, ...argv], { detached: true, stdio: ["ignore", "pipe", fd] });
  closeSync(fd);
  return new Promise((resolve, reject) => {
    let buf = "", settled = false;
    const finish = (err, url) => {
      if (settled) return;
      settled = true; clearTimeout(timer); child.stdout.destroy(); child.unref();
      err ? reject(err) : resolve(url);
    };
    const timer = setTimeout(() => finish(new RoomsError("viewer_failed", `the viewer didn't start in ${timeoutMs / 1000} s; see ${log}`, log)), timeoutMs);
    child.stdout.on("data", (d) => { buf += d; const m = /^(http:\/\/\S+)$/m.exec(buf); if (m) finish(null, m[1]); });
    child.on("exit", (code) => {
      let why = buf.trim();
      try { why = JSON.parse(why).error ?? why; } catch {}
      finish(new RoomsError("viewer_failed", `the viewer stopped (exit ${code})${why ? `: ${why}` : ""}; see ${log}`, log));
    });
  });
}

// npm link runs this through a symlink, so the two paths match only once resolved.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main(process.argv.slice(2), undefined, undefined, { detach: detachViewer }).then((c) => process.exit(c));
