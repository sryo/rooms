import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync, readFileSync, mkdirSync, rmSync, writeFileSync, copyFileSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createRooms, RoomsError, stableNode, containerBin, remedyFor } from "../rooms.mjs";
import { acquireFileLock } from "../locks.mjs";
import { tmpHome, fakeRuntime, fakeFetch } from "./helpers.mjs";

const make = (opts = {}) => {
  const home = opts.home ?? tmpHome();
  const runtime = opts.runtime ?? fakeRuntime();
  const fetch = opts.fetch ?? fakeFetch();
  const rooms = createRooms({ home, runtime, fetch, sleep: async () => {}, image: "rooms-chrome:test", portBase: 9300, physicalMemory: 64 * 2 ** 30 });
  return { home, runtime, fetch, rooms };
};
const code = (fn) => fn().then(() => null, (e) => (e instanceof RoomsError ? e.code : `not RoomsError: ${e.message}`));

// ---------- M1: registry ----------
test("init writes one room with a fixed profile path, a loopback port and a token, mode 0600", async () => {
  const { home, rooms } = make();
  const r = await rooms.init("work");
  assert.equal(r.name, "work");
  assert.equal(r.profile, join(home, "profiles", "work"));
  assert.equal(r.cdp.host, "127.0.0.1");
  assert.equal(r.cdp.port, 9300);
  assert.match(r.cdp.token, /^[0-9a-f]{48}$/);
  assert.ok(existsSync(r.profile));
  const file = join(home, "rooms.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).rooms.work, r);
});

test("names are validated and unique; ports don't collide", async () => {
  const { rooms } = make();
  assert.equal(await code(() => rooms.init("Bad Name")), "bad_name");
  assert.equal(await code(() => rooms.init("../x")), "bad_name");
  const a = await rooms.init("a");
  const b = await rooms.init("b");
  assert.notEqual(a.cdp.port, b.cdp.port);
  assert.notEqual(a.cdp.token, b.cdp.token);
  assert.equal(await code(() => rooms.init("a")), "room_exists");
});

test("the profile path can't be overridden: it is always <home>/profiles/<name>", async () => {
  const { home, rooms } = make();
  const r = await rooms.init("x", { profile: "/tmp/elsewhere" });
  assert.equal(r.profile, join(home, "profiles", "x"));
});

// ---------- M2: runtime argv ----------
test("up runs the container bound to host loopback only, with the profile mounted and the token in an env file", async () => {
  const { home, runtime, rooms } = make();
  const r = await rooms.init("work");
  await rooms.up("work");
  const run = runtime.calls.find((c) => c[0] === "run");
  const at = (flag) => run[run.indexOf(flag) + 1];
  assert.equal(at("--name"), "rooms-work");
  assert.equal(at("--publish"), `127.0.0.1:${r.cdp.port}:9223`);
  assert.equal(at("--volume"), `${r.profile}:/profile`);
  assert.ok(run.includes(`${join(home, "downloads", "work")}:/downloads`));
  assert.ok(existsSync(join(home, "downloads", "work")));
  assert.equal(at("--shm-size"), "1536M");
  assert.equal(at("--memory"), "3G");
  assert.ok(run.includes("--detach"));
  assert.ok(!run.includes("--rm"), "a room's container is never auto-removed");
  assert.equal(run.at(-1), "rooms-chrome:test");
  assert.ok(!run.join(" ").includes(r.cdp.token), "token never on the command line");
  const envFile = at("--env-file"); // read by images that predate the token file, then removed
  assert.ok(envFile.startsWith(home));
  assert.equal(existsSync(envFile), false);
});

test("shared memory is half the room's RAM, capped at 2 GiB", async () => {
  for (const [memory, expected] of [["2G", "1G"], ["3G", "1536M"], ["8G", "2G"]]) {
    const home = tmpHome(), runtime = fakeRuntime();
    const rooms = createRooms({ home, runtime, fetch: fakeFetch(), memory, sleep: async () => {} });
    await rooms.init("job");
    await rooms.up("job");
    const run = runtime.calls.find((x) => x[0] === "run");
    assert.equal(run[run.indexOf("--shm-size") + 1], expected);
  }
});

test("no `container` CLI is runtime_missing, before anything is written", async () => {
  const { rooms } = make({ runtime: fakeRuntime({ missing: true }) });
  await rooms.init("a");
  assert.equal(await code(() => rooms.up("a")), "runtime_missing");
});

// ---------- M3: lifecycle and the profile rules ----------
test("up refuses a room whose profile is gone, and never recreates it", async () => {
  const { runtime, rooms } = make();
  const r = await rooms.init("work");
  rmSync(r.profile, { recursive: true });
  assert.equal(await code(() => rooms.up("work")), "profile_missing");
  assert.ok(!existsSync(r.profile));
  assert.equal(runtime.calls.filter((c) => c[0] === "run").length, 0);
});

test("up on an unknown room is room_unknown; on a running one, profile_in_use", async () => {
  const { rooms } = make();
  assert.equal(await code(() => rooms.up("nope")), "room_unknown");
  await rooms.init("work");
  await rooms.up("work");
  assert.equal(await code(() => rooms.up("work")), "profile_in_use");
});

test("up waits for CDP through the relay with the token in the path, then reports the browser", async () => {
  let n = 0;
  const fetch = fakeFetch(() => ++n > 3);
  const { rooms } = make({ fetch });
  const r = await rooms.init("work");
  const s = await rooms.up("work");
  assert.equal(s.browser, "Chromium/150.0");
  assert.equal(fetch.seen.at(-1), `http://127.0.0.1:${r.cdp.port}/${r.cdp.token}/json/version`);
});

test("a room that never answers is health_timeout, and its container is stopped, profile kept", async () => {
  const { runtime, rooms } = make({ fetch: fakeFetch(() => false) });
  const r = await rooms.init("work");
  assert.equal(await code(() => rooms.up("work", { timeoutMs: 50 })), "health_timeout");
  assert.ok(runtime.calls.some((c) => c[0] === "stop" && c.at(-1) === "rooms-work"));
  assert.ok(existsSync(r.profile));
});

test("down stops and deletes the container but keeps the profile and the registry entry", async () => {
  const { runtime, rooms } = make();
  const r = await rooms.init("work");
  await rooms.up("work");
  await rooms.down("work");
  assert.ok(!runtime.containers.has("rooms-work"));
  assert.ok(existsSync(r.profile));
  assert.equal((await rooms.status("work")).state, "down");
  await rooms.up("work"); // and it comes back on the same profile
  assert.equal(runtime.calls.filter((c) => c[0] === "run").length, 2);
});

test("status reports up/down; endpoint() gives a URL any CDP client can use", async () => {
  const { rooms } = make();
  const r = await rooms.init("work");
  assert.equal((await rooms.status("work")).state, "down");
  await rooms.up("work");
  const s = await rooms.status("work");
  assert.equal(s.state, "up");
  assert.equal(s.browser, "Chromium/150.0");
  assert.equal(rooms.endpoint("work"), `http://127.0.0.1:${r.cdp.port}/${r.cdp.token}`);
  assert.deepEqual((await rooms.list()).map((x) => [x.name, x.state]), [["work", "up"]]);
});

test("a registry written by a newer version, or corrupt, is refused rather than overwritten", async () => {
  const { home, rooms } = make();
  mkdirSync(home, { recursive: true });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(home, "rooms.json"), "{not json");
  assert.equal(await code(() => rooms.init("a")), "registry_corrupt");
  writeFileSync(join(home, "rooms.json"), JSON.stringify({ version: 99, rooms: {} }));
  assert.equal(await code(() => rooms.init("a")), "registry_version");
});

test("up holds the Mac awake (system only, display free to lock) while the room is up; down releases it", async () => {
  const held = [];
  const rooms = createRooms({ home: tmpHome(), runtime: fakeRuntime(), fetch: fakeFetch(), sleep: async () => {}, awake: { start: () => { held.push("on"); return 4242; }, stop: (pid) => held.push(`off ${pid}`) } });
  await rooms.init("work");
  await rooms.up("work");
  assert.deepEqual(held, ["on"]);
  await rooms.down("work");
  assert.deepEqual(held, ["on", "off 4242"]);
});

test("the awake hold waits on the container's runtime helper, so it ends when the container stops on its own", async () => {
  const runtime = fakeRuntime(), waited = [];
  runtime.helperPid = (cname) => (cname === "rooms-work" ? 777 : null);
  const rooms = createRooms({ home: tmpHome(), runtime, fetch: fakeFetch(), sleep: async () => {}, physicalMemory: 64 * 2 ** 30, awake: { start: (pid) => { waited.push(pid); return 4242; }, stop: () => {} } });
  await rooms.init("work");
  await rooms.up("work");
  assert.deepEqual(waited, [777]);
});

test("R4 at the memory limit, up names the rooms that are up and a tab in one before stopping any", async () => {
  const home = tmpHome(), runtime = fakeRuntime();
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, memory: "3G", physicalMemory: 6 * 2 ** 30 });
  await rooms.init("a");
  await rooms.init("b");
  await rooms.up("a");
  const e = await rooms.up("b").then(() => null, (x) => x);
  assert.equal(e.code, "no_memory");
  assert.match(e.message, /rooms up: a\b/);
  const remedy = remedyFor(e, "b");
  assert.match(remedy, /^new_tab \{url, app:"room:b"\} opens the page in a\b/);
  assert.ok(remedy.indexOf("rooms down") > remedy.indexOf("new_tab"), remedy);
});

test("up refuses a room that would put the rooms past 80% of the Mac's memory, and stops nothing", async () => {
  const home = tmpHome(), runtime = fakeRuntime();
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, memory: "3G", physicalMemory: 6 * 2 ** 30 });
  await rooms.init("a");
  await rooms.init("b");
  await rooms.up("a");
  assert.equal(await code(() => rooms.up("b")), "no_memory");
  assert.equal(runtime.calls.filter((c) => c[0] === "run").length, 1);
  assert.equal((await rooms.status("a")).state, "up");
});

test("status says when the room came up; down clears that record and leaves the profile alone", async () => {
  const { home, rooms } = make();
  const r = await rooms.init("work");
  await rooms.up("work");
  assert.ok(!Number.isNaN(Date.parse((await rooms.status("work")).since)));
  mkdirSync(join(r.profile, "Default", "Code Cache", "js"), { recursive: true });
  writeFileSync(join(r.profile, "Default", "Code Cache", "js", "x"), "compiled");
  writeFileSync(join(r.profile, "Default", "Cookies"), "kept");
  await rooms.down("work");
  assert.equal(readFileSync(join(r.profile, "Default", "Code Cache", "js", "x"), "utf8"), "compiled");
  assert.equal(readFileSync(join(r.profile, "Default", "Cookies"), "utf8"), "kept");
  assert.equal(existsSync(join(home, "run", "work.started")), false);
});

test("up refuses an image older than the profile before starting Chromium", async () => {
  const runtime = fakeRuntime();
  runtime.imageVersion = () => "155.0.0.0";
  const { rooms } = make({ runtime });
  const r = await rooms.init("work");
  writeFileSync(join(r.profile, "Last Version"), "156.0.8078.73\n");
  assert.equal(await code(() => rooms.up("work")), "profile_newer");
  assert.equal(runtime.calls.some((c) => c[0] === "run"), false);
  runtime.imageVersion = () => "156.0.8078.73";
  await rooms.up("work");
});

test("up checks the image's Chromium version once per image build", async () => {
  const runtime = fakeRuntime();
  let digest = "sha256:a", version = "156.0.8078.73", checks = 0;
  runtime.imageInfo = () => ({ digest, built: "2026-10-31T00:00:00Z" });
  runtime.imageVersion = () => { checks++; return version; };
  const { rooms } = make({ runtime });
  const r = await rooms.init("work");
  writeFileSync(join(r.profile, "Last Version"), "156.0.8078.73\n");
  await rooms.up("work"); await rooms.down("work");
  await rooms.up("work"); await rooms.down("work");
  assert.equal(checks, 1, "the same build is not asked again");
  digest = "sha256:b"; version = "155.0.0.0";
  assert.equal(await code(() => rooms.up("work")), "profile_newer", "a new build is asked, and an older Chromium still refused");
  assert.equal(checks, 2);
  assert.equal(await code(() => rooms.up("work")), "profile_newer", "a cached older version is refused too");
  assert.equal(checks, 2);
});

test("up refuses only a major-version drop, and says how to get out of it", async () => {
  const runtime = fakeRuntime();
  let version = "156.0.8078.73";
  runtime.imageVersion = () => version;
  const { rooms } = make({ runtime });
  const r = await rooms.init("work");
  writeFileSync(join(r.profile, "Last Version"), "156.0.8078.80\n");
  await rooms.up("work");
  assert.ok((await rooms.events("work")).some((e) => e.event === "image-older" && e.profile === "156.0.8078.80"), "a patch-level drop starts, and is logged");
  await rooms.down("work");
  version = "155.0.7000.1";
  const e = await rooms.up("work").catch((x) => x);
  assert.equal(e.code, "profile_newer");
  assert.match(e.message, /rooms update/);
  assert.match(e.message, /rooms snapshot restore work/);
});

test("up reads Last Version only as a small plain file, and never repeats what it holds", async () => {
  const runtime = fakeRuntime();
  let checks = 0;
  runtime.imageVersion = () => { checks++; return "156.0.8078.73"; };
  const { home, rooms } = make({ runtime });
  const r = await rooms.init("work");
  const lv = join(r.profile, "Last Version"), secret = join(home, "secret");
  writeFileSync(secret, "999.0.0.0");
  symlinkSync(secret, lv);
  await rooms.up("work"); await rooms.down("work");
  rmSync(lv);
  writeFileSync(lv, "TOPSECRET garbage");
  await rooms.up("work"); await rooms.down("work");
  rmSync(lv);
  spawnSync("mkfifo", [lv]);
  await rooms.up("work"); await rooms.down("work");
  assert.equal(checks, 0, "an unusable file skips the check rather than blocking the room");
  assert.ok(!JSON.stringify(await rooms.events("work")).includes("TOPSECRET"));
});

test("a version probe that fails doesn't block up, and the cache keeps every build it has seen", async () => {
  const runtime = fakeRuntime();
  let digest = "sha256:a", checks = 0, broken = true;
  runtime.imageInfo = () => ({ digest });
  runtime.imageVersion = () => { checks++; if (broken) throw new RoomsError("runtime_error", "builder hiccup"); return "156.0.8078.73"; };
  const { rooms } = make({ runtime });
  const r = await rooms.init("work");
  writeFileSync(join(r.profile, "Last Version"), "156.0.8078.73");
  await rooms.up("work"); await rooms.down("work");
  broken = false;
  for (const d of ["sha256:a", "sha256:b", "sha256:a", "sha256:b"]) { digest = d; await rooms.up("work"); await rooms.down("work"); }
  assert.equal(checks, 3, "a failed probe isn't cached; a and b are each asked once");
  runtime.imageInfo = () => null;
  await rooms.up("work");
  assert.equal(checks, 3, "a missing image is left for container run to report");
});

test("a room whose restart fails keeps being retried, with backoff, and tells the user once", async () => {
  let healthy = true, t = Date.parse("2026-11-01T00:00:00Z"), runFails = false;
  const notes = [];
  const runtime = fakeRuntime(), exec = runtime.exec.bind(runtime);
  runtime.exec = (argv) => { if (argv[0] !== "run" || !runFails) return exec(argv); runtime.calls.push(argv); return { code: 1, stdout: "", stderr: "no space" }; };
  const rooms = createRooms({ home: tmpHome(), runtime, fetch: fakeFetch(() => healthy), sleep: async () => {}, physicalMemory: 64 * 2 ** 30, now: () => t, notify: (title, body) => notes.push(`${title}: ${body}`) });
  await rooms.init("work");
  await rooms.up("work");
  healthy = false; runFails = true;
  const first = await rooms.heartbeat("work", { after: 1 });
  assert.equal(first.state, "restart_failed");
  assert.equal(first.retryAt, new Date(t + 60000).toISOString());
  assert.equal(notes.length, 1);
  assert.match(notes[0], /work.*no space/);
  assert.equal((await rooms.heartbeat("work")).state, "restart_failed", "before retryAt nothing is tried");
  assert.equal(runtime.calls.filter((c) => c[0] === "run").length, 2);
  t += 60000;
  const second = await rooms.heartbeat("work");
  assert.equal(runtime.calls.filter((c) => c[0] === "run").length, 3);
  assert.equal(second.retryAt, new Date(t + 120000).toISOString(), "the wait doubles");
  assert.equal(notes.length, 1, "told once, not every retry");
  const d = await rooms.doctor("work");
  assert.match(d.checks.find((c) => c.id === "container").detail, /restart failing.*no space/);
  t += 120000; runFails = false; healthy = true;
  assert.equal((await rooms.heartbeat("work")).state, "restarted");
  assert.equal(notes.length, 2);
  assert.match(notes[1], /work.*back up/);
  assert.equal((await rooms.heartbeat("work")).state, "up");
  healthy = false; runFails = true;
  await rooms.heartbeat("work", { after: 1 });
  await rooms.down("work");
  t += 3600000;
  assert.equal((await rooms.heartbeat("work")).state, "down", "a deliberate down ends the retries");
});

test("checkpoint clones a stopped profile, restore keeps its replaced profile, and prune removes only the checkpoint", async () => {
  const home = tmpHome(), runtime = fakeRuntime(), cloned = [];
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, cloneFile: (from, to) => { cloned.push(from); copyFileSync(from, to); } });
  const r = await rooms.init("work");
  writeFileSync(join(r.profile, "Last Version"), "156.0.8078.73");
  writeFileSync(join(r.profile, "sentinel"), "before");
  await rooms.up("work");
  assert.equal(await code(() => rooms.checkpoint("work", "before-update")), "room_up");
  await rooms.down("work");
  const checkpoint = await rooms.checkpoint("work", "before-update");
  assert.equal(checkpoint.id, "before-update");
  assert.equal(readFileSync(join(home, "checkpoints", "work", "before-update", "sentinel"), "utf8"), "before");
  assert.ok(cloned.some((p) => p.endsWith("sentinel")));
  writeFileSync(join(r.profile, "sentinel"), "after");
  await rooms.up("work");
  assert.equal(await code(() => rooms.restore("work", "before-update")), "room_up");
  await rooms.down("work");
  const restored = await rooms.restore("work", "before-update");
  assert.equal(readFileSync(join(r.profile, "sentinel"), "utf8"), "before");
  assert.equal(readFileSync(join(restored.previous, "sentinel"), "utf8"), "after");
  assert.deepEqual((await rooms.checkpoints("work")).filter((x) => x.kind === "checkpoint").map((x) => x.id), ["before-update"]);
  await rooms.prune("work", "before-update");
  assert.equal(existsSync(join(home, "checkpoints", "work", "before-update")), false);
  assert.equal(readFileSync(join(r.profile, "sentinel"), "utf8"), "before");
});

test("a clone failure leaves the current profile and no partial checkpoint", async () => {
  const home = tmpHome();
  const runtime = fakeRuntime();
  const normal = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, cloneFile: copyFileSync });
  const r = await normal.init("work");
  writeFileSync(join(r.profile, "sentinel"), "current");
  const broken = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, cloneFile: () => { throw new Error("clone unavailable"); } });
  assert.equal(await code(() => broken.checkpoint("work", "broken")), "checkpoint_failed");
  assert.equal(existsSync(join(home, "checkpoints", "work", "broken")), false);
  await normal.checkpoint("work", "good");
  assert.equal(await code(() => broken.restore("work", "good")), "restore_failed");
  assert.equal(readFileSync(join(r.profile, "sentinel"), "utf8"), "current");
});

test("heartbeat restarts the same profile after three consecutive CDP failures", async () => {
  let healthy = true;
  const { rooms, runtime, fetch } = make({ fetch: fakeFetch(() => healthy) });
  const room = await rooms.init("work");
  await rooms.up("work");
  healthy = false;
  assert.deepEqual(await rooms.heartbeat("work"), { name: "work", state: "unhealthy", failures: 1 });
  assert.deepEqual(await rooms.heartbeat("work"), { name: "work", state: "unhealthy", failures: 2 });
  healthy = true;
  assert.equal((await rooms.heartbeat("work")).state, "up");
  healthy = false;
  await rooms.heartbeat("work");
  await rooms.heartbeat("work");
  fetch.seen.length = 0;
  const orig = fetch.seen.push.bind(fetch.seen);
  fetch.seen.push = (...urls) => { const n = orig(...urls); if (n >= 3) healthy = true; return n; };
  const result = await rooms.heartbeat("work");
  assert.equal(result.state, "restarted");
  assert.equal(result.profile, room.profile);
  assert.equal(runtime.calls.filter((c) => c[0] === "run").length, 2);
  assert.ok(runtime.calls.some((c) => c[0] === "stop" && c.at(-1) === "rooms-work"));
});

test("heartbeat never starts a deliberately stopped room", async () => {
  const { rooms, runtime } = make();
  await rooms.init("work");
  assert.deepEqual(await rooms.heartbeat("work"), { name: "work", state: "down", failures: 0 });
  assert.equal(runtime.calls.some((c) => c[0] === "run"), false);
});

test("doctor returns typed states and autostart writes a private login agent", async () => {
  const home = tmpHome(), runtime = fakeRuntime();
  let healthy = true;
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(() => healthy), sleep: async () => {}, launchAgents: join(home, "LaunchAgents") });
  const room = await rooms.init("work");
  assert.equal((await rooms.doctor("work")).code, "room_down");
  const agent = await rooms.autostart("work");
  assert.equal(statSync(agent.path).mode & 0o777, 0o600);
  const plist = readFileSync(agent.path, "utf8");
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<string>watch<\/string><string>work<\/string><string>--start<\/string>/);
  await rooms.up("work");
  assert.equal((await rooms.doctor("work")).code, "healthy");
  healthy = false;
  assert.equal((await rooms.doctor("work")).code, "cdp_unhealthy");
  await rooms.autostart("work", false);
  assert.equal(existsSync(agent.path), false);
  assert.equal(existsSync(room.profile), true);
});

test("per-room Chromium flags reach the guest one per line, without shell splitting", async () => {
  const { home, rooms, runtime } = make();
  await rooms.init("mobile");
  const flags = ["--user-agent=Mozilla/5.0 (Linux; Android 14) Mobile", "--touch-events=enabled"];
  assert.deepEqual(await rooms.flagsSet("mobile", flags), flags);
  assert.equal(await code(() => rooms.flagsSet("mobile", ["--remote-debugging-address=0.0.0.0"])), "bad_flag");
  await rooms.up("mobile");
  assert.equal(readFileSync(join(home, "control", "mobile", "flags"), "utf8"), flags.join("\n") + "\n");
  assert.equal(runtime.calls.filter((c) => c[0] === "run").length, 1);
  assert.equal(await code(() => rooms.flagsSet("mobile", flags)), "room_up");
});

test("up, status and list never carry the token, so it stays out of transcripts; endpoint is the one way to get it", async () => {
  const { rooms } = make();
  const r = await rooms.init("work");
  const outputs = [await rooms.up("work"), await rooms.status("work"), await rooms.list(), await rooms.doctor("work")];
  for (const o of outputs) assert.ok(!JSON.stringify(o).includes(r.cdp.token), JSON.stringify(o));
  assert.equal((await rooms.status("work")).port, r.cdp.port);
});

test("profiles a restore replaced are listed with the checkpoints and can be deleted one at a time, never automatically", async () => {
  const { rooms } = make();
  const r = await rooms.init("work");
  writeFileSync(join(r.profile, "sentinel"), "before");
  await rooms.checkpoint("work", "good");
  const { previous } = await rooms.restore("work", "good");
  await rooms.restore("work", "good");
  const listed = await rooms.checkpoints("work");
  const replaced = listed.filter((c) => c.kind === "replaced");
  assert.deepEqual(listed.filter((c) => c.kind === "checkpoint").map((c) => c.id), ["good"]);
  assert.equal(replaced.length, 2);
  const id = previous.split("/").at(-1);
  assert.ok(replaced.some((c) => c.id === id));
  await rooms.prune("work", id);
  assert.equal(existsSync(previous), false);
  assert.equal((await rooms.checkpoints("work")).filter((c) => c.kind === "replaced").length, 1);
  assert.equal(readFileSync(join(r.profile, "sentinel"), "utf8"), "before");
});

test("init keeps the rooms folder out of Time Machine, where its sessions would sit on the backup disk", async () => {
  const home = tmpHome(), excluded = [];
  const rooms = createRooms({ home, runtime: fakeRuntime(), fetch: fakeFetch(), sleep: async () => {}, excludeFromBackup: (p) => excluded.push(p) });
  await rooms.init("work");
  await rooms.init("other");
  assert.deepEqual(excluded, [home, home]);
});

test("set gives one room its own memory, used from its next up; the memory check adds up what each running room was given", async () => {
  const home = tmpHome(), runtime = fakeRuntime();
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, memory: "2G", physicalMemory: 9 * 2 ** 30 });
  await rooms.init("figma");
  await rooms.init("jobs");
  assert.deepEqual(await rooms.set("figma", { memory: "6G" }), { name: "figma", memory: "6G" });
  assert.equal(await code(() => rooms.set("figma", { memory: "lots" })), "bad_memory");
  assert.equal(await code(() => rooms.set("figma", { color: "red" })), "bad_setting");
  await rooms.up("figma");
  const run = runtime.calls.find((c) => c[0] === "run");
  assert.equal(run[run.indexOf("--memory") + 1], "6G");
  assert.equal(run[run.indexOf("--shm-size") + 1], "2G");
  assert.equal(await code(() => rooms.up("jobs")), "no_memory"); // 6G + 2G > 80% of 9G
  assert.equal(await code(() => rooms.set("figma", { memory: "4G" })), "room_up");
});

test("a room with an idle limit is stopped by its watcher once no client has sent anything for that long; with idle=off it stays up", async () => {
  let idleMs = 0;
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith("/rooms/activity") ? { idleMs } : { Browser: "Chromium/150.0" }) });
  const home = tmpHome(), runtime = fakeRuntime();
  const rooms = createRooms({ home, runtime, fetch, sleep: async () => {}, physicalMemory: 64 * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  await rooms.init("work");
  await rooms.init("always");
  assert.equal(await code(() => rooms.set("work", { idle: "soon" })), "bad_idle");
  assert.deepEqual(await rooms.set("work", { idle: "30m" }), { name: "work", idle: "30m" });
  assert.deepEqual(await rooms.set("always", { idle: "off" }), { name: "always", idle: "off" });
  await rooms.up("work");
  await rooms.up("always");
  idleMs = 29 * 60000;
  assert.equal((await rooms.heartbeat("work")).state, "up");
  idleMs = 31 * 60000;
  assert.equal((await rooms.heartbeat("always")).state, "up");
  assert.equal((await rooms.heartbeat("work")).state, "stopped_idle");
  assert.equal((await rooms.status("work")).state, "down");
  assert.equal((await rooms.doctor("work")).stopRequested, true, "an idle stop is deliberate: autostart won't bring it back");
});

test("a room with no idle setting stops after an hour nothing has used it", async () => {
  let idleMs = 0;
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith("/rooms/activity") ? { idleMs } : { Browser: "Chromium/150.0" }) });
  const home = tmpHome(), runtime = fakeRuntime();
  const rooms = createRooms({ home, runtime, fetch, sleep: async () => {}, physicalMemory: 64 * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  await rooms.init("work");
  await rooms.up("work");
  idleMs = "7200000";
  assert.equal((await rooms.heartbeat("work")).state, "up", "a malformed activity report cannot authorize a stop");
  idleMs = 59 * 60000;
  assert.equal((await rooms.heartbeat("work")).state, "up");
  idleMs = 61 * 60000;
  assert.equal((await rooms.heartbeat("work")).state, "stopped_idle");
  assert.equal((await rooms.status("work")).state, "down");
});

// Rooms with no watcher of their own: `used` maps a room's port to how long nothing has used it.
async function unwatched({ physicalMemory = 64 } = {}) {
  const used = {}, home = tmpHome(), runtime = fakeRuntime();
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith("/rooms/activity") ? { idleMs: used[new URL(url).port] ?? 0 } : { Browser: "Chromium/150.0" }) });
  const rooms = createRooms({ home, runtime, fetch, sleep: async () => {}, portBase: 9300, physicalMemory: physicalMemory * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  for (const n of ["fresh", "kept", "stale", "seen", "watched"]) used[n] = (await rooms.init(n)).cdp.port;
  const idle = (name, ms) => { used[used[name]] = ms; };
  const upNow = async () => (await rooms.list()).filter((r) => r.state === "up").map((r) => r.name);
  return { home, runtime, rooms, idle, upNow };
}

test("stopIdle stops only the rooms unused past their limit that no watcher or viewer has and idle=off doesn't keep", async () => {
  const { home, rooms, idle, upNow } = await unwatched();
  await rooms.set("kept", { idle: "off" });
  for (const n of ["fresh", "kept", "stale", "seen", "watched"]) { await rooms.up(n); idle(n, 2 * 3600000); }
  idle("fresh", 59 * 60000);
  await rooms.holdTab("seen", "T1");
  await rooms.claimWatch("watched");
  assert.deepEqual((await rooms.stopIdle()).map((r) => r.name), ["stale"]);
  assert.deepEqual(await upNow(), ["fresh", "kept", "seen", "watched"]);
  assert.ok((await rooms.events("stale")).some((e) => e.event === "idle-down"));
  assert.ok(existsSync(join(home, "control", "stale", "stop")), "a deliberate stop: autostart won't bring it back");
});

test("an up with no memory left stops rooms unused past their limit first, and is refused only when every room is in use", async () => {
  const { rooms, idle, upNow } = await unwatched({ physicalMemory: 8 }); // 80% holds two 3G rooms
  await rooms.up("fresh");
  await rooms.up("stale");
  assert.equal(await code(() => rooms.up("seen")), "no_memory");
  idle("stale", 61 * 60000);
  assert.equal((await rooms.up("seen")).state, "up");
  assert.deepEqual(await upNow(), ["fresh", "seen"]);
});

test("set device=phone gives the room a phone's flags and device=desktop clears them; custom flags replace the preset", async () => {
  const { rooms } = make();
  await rooms.init("m");
  assert.deepEqual(await rooms.set("m", { device: "phone" }), { name: "m", device: "phone" });
  const phone = await rooms.flags("m");
  assert.ok(phone.includes("--touch-events=enabled"));
  assert.ok(phone.some((f) => /^--user-agent=.*Mobile/.test(f)));
  assert.equal(await code(() => rooms.set("m", { device: "tablet" })), "bad_device");
  await rooms.set("m", { device: "desktop" });
  assert.deepEqual(await rooms.flags("m"), []);
  await rooms.set("m", { device: "phone" });
  await rooms.flagsSet("m", ["--window-size=800,600"]);
  assert.deepEqual(await rooms.set("m", {}), { name: "m" });
});

test("doctor lists each check with pass|warn|fail|skip, how much it matters, and the command that fixes it", async () => {
  let protocol = 1;
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith("/health") ? { ok: true, protocol } : { Browser: "Chromium/150.0" }) });
  const rooms = createRooms({ home: tmpHome(), runtime: fakeRuntime(), fetch, sleep: async () => {}, physicalMemory: 64 * 2 ** 30 });
  await rooms.init("work");
  const down = Object.fromEntries((await rooms.doctor("work")).checks.map((c) => [c.id, c]));
  assert.deepEqual([down.profile.status, down.container.status, down.cdp.status], ["pass", "fail", "skip"]);
  assert.equal(down.container.severity, "required");
  assert.equal(down.container.remedy, "rooms up work");
  await rooms.up("work");
  await rooms.siteAdd("work", "https://a.test/");
  await rooms.logEvent("work", "check", { sites: { "https://a.test": "signed_out" } });
  const d = await rooms.doctor("work");
  const up = Object.fromEntries(d.checks.map((c) => [c.id, c]));
  assert.equal(d.ok, true);
  assert.equal(up.cdp.status, "pass");
  assert.deepEqual([up.image.status, up.image.severity], ["warn", "recommended"]);
  assert.match(up.image.remedy, /container build/);
  assert.deepEqual([up.sites.status, up.sites.severity, up.sites.remedy], ["warn", "info", "rooms check work"]);
  protocol = 2;
  assert.equal(Object.fromEntries((await rooms.doctor("work")).checks.map((c) => [c.id, c])).image.status, "pass");
});

test("doctor warns when the room runs an older build than the image, or the image is a month old", async () => {
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith("/health") ? { ok: true, protocol: 2 } : { Browser: "Chromium/156.0" }) });
  const runtime = fakeRuntime();
  let running = "sha256:new", built = "2026-10-30T00:00:00Z";
  runtime.imageInfo = () => ({ digest: "sha256:new", built });
  runtime.containerImage = () => running;
  const home = tmpHome();
  const rooms = createRooms({ home, runtime, fetch, sleep: async () => {}, physicalMemory: 64 * 2 ** 30, now: () => Date.parse("2026-10-31T00:00:00Z") });
  await rooms.init("work");
  await rooms.up("work");
  const image = async () => Object.fromEntries((await rooms.doctor("work")).checks.map((c) => [c.id, c])).image;
  assert.equal((await image()).status, "pass");
  running = "sha256:old";
  let i = await image();
  assert.equal(i.status, "warn");
  assert.match(i.detail, /older build/);
  assert.equal(i.remedy, "rooms down work && rooms up work", "the image is already built: a restart is enough");
  running = "sha256:new"; built = "2026-09-20T00:00:00Z";
  i = await image();
  assert.equal(i.status, "warn");
  assert.match(i.detail, /41 days/);
  assert.equal(i.remedy, "rooms update");
  mkdirSync(join(home, "run"), { recursive: true });
  writeFileSync(join(home, "run", "update.json"), JSON.stringify({ checkedAt: "2026-10-30T12:00:00Z", failing: null }));
  assert.equal((await image()).status, "pass", "a recent build that found nothing newer counts as current");
  writeFileSync(join(home, "run", "update.json"), JSON.stringify({ checkedAt: "2026-10-30T12:00:00Z", failing: "apt failed" }));
  i = await image();
  assert.equal(i.status, "warn");
  assert.match(i.detail, /apt failed/);
});

test("up refuses a concurrent start and releases its lock after starting", async () => {
  const { home, rooms } = make();
  await rooms.init("work");
  const path = join(home, "control", "work", "up.lock.sqlite");
  const lock = await acquireFileLock(path);
  try { assert.equal(await code(() => rooms.up("work")), "room_busy"); }
  finally { lock.release(); }
  await rooms.up("work");
  const after = await acquireFileLock(path);
  assert.ok(after);
  after.release();
});

test("status says who started the room and when; a second watcher steps aside for a live one", async () => {
  const { rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  const s = await rooms.status("work");
  assert.equal(s.owner.pid, process.pid);
  assert.equal(s.since, s.owner.startedAt);
  assert.deepEqual(await rooms.claimWatch("work", process.pid), { claimed: true, pid: process.pid });
  assert.deepEqual(await rooms.claimWatch("work", 4242), { claimed: false, pid: process.pid });
  assert.equal((await rooms.status("work")).watcher, process.pid);
  await rooms.down("work");
  assert.equal((await rooms.status("work")).owner, undefined);
});

test("a watcher claim follows the lock, not a reused pid in watcher.json", async () => {
  const { home, rooms } = make();
  await rooms.init("work");
  const path = join(home, "control", "work", "watcher.json");
  mkdirSync(join(home, "control", "work"), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid: process.pid, since: "old" }));
  assert.deepEqual(await rooms.claimWatch("work", 4242), { claimed: true, pid: 4242 });
  assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, 4242);
  const other = make({ home }).rooms;
  assert.deepEqual(await other.claimWatch("work", 5000), { claimed: false, pid: 4242 });
});

test("up hands the token to the room in its read-only control folder and leaves no env file behind", async () => {
  const { home, runtime, rooms } = make();
  const r = await rooms.init("work");
  await rooms.up("work");
  const file = join(home, "control", "work", "token");
  assert.equal(readFileSync(file, "utf8"), r.cdp.token + "\n");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(join(home, "run", "work.env")), false);
  assert.ok(runtime.calls.find((c) => c[0] === "run").includes("ROOMS_TOKEN_FILE=/rooms/token"));
});

test("rotate gives the room a new token without restarting it, so nothing has to sign in again", async () => {
  const { home, runtime, rooms } = make();
  const r = await rooms.init("work");
  await rooms.up("work");
  const before = runtime.calls.length;
  const out = await rooms.rotate("work");
  assert.ok(!JSON.stringify(out).includes(r.cdp.token));
  const token = JSON.parse(readFileSync(join(home, "rooms.json"), "utf8")).rooms.work.cdp.token;
  assert.match(token, /^[0-9a-f]{48}$/);
  assert.notEqual(token, r.cdp.token);
  assert.equal(readFileSync(join(home, "control", "work", "token"), "utf8"), token + "\n");
  assert.deepEqual(runtime.calls.slice(before).map((c) => c[0]).filter((c) => c !== "list"), []);
  assert.equal((await rooms.events("work")).at(-1).event, "token-rotated");
});

test("a viewer's mark held by a dead process holds nothing, and a release leaves a newer mark alone", async () => {
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith("/rooms/activity") ? { idleMs: 3600000 } : { Browser: "Chromium/150.0" }) });
  const home = tmpHome();
  const rooms = createRooms({ home, runtime: fakeRuntime(), fetch, sleep: async () => {}, physicalMemory: 64 * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  await rooms.init("work");
  await rooms.set("work", { idle: "30m" });
  await rooms.up("work");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const first = await rooms.holdTab("work", "T1", dead);
  const second = await rooms.holdTab("work", "T1", dead);
  first();
  assert.ok(existsSync(join(home, "control", "work", "viewing", "T1.json")));
  assert.equal((await rooms.heartbeat("work")).state, "stopped_idle");
  second();
});

test("an idle room isn't stopped while the user has one of its tabs in the viewer", async () => {
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith("/rooms/activity") ? { idleMs: 3600000 } : url.endsWith("/json/list") ? [{ id: "T1", type: "page" }] : { Browser: "Chromium/150.0" }) });
  const home = tmpHome();
  const rooms = createRooms({ home, runtime: fakeRuntime(), fetch, sleep: async () => {}, physicalMemory: 64 * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  await rooms.init("work");
  await rooms.set("work", { idle: "30m" });
  await rooms.up("work");
  const release = await rooms.holdTab("work", "T1");
  assert.deepEqual([(await rooms.heartbeat("work")).state, (await rooms.heartbeat("work")).heldBy], ["up", "user"]);
  const marker = join(home, "control", "work", "viewing", "T1.json");
  const original = readFileSync(marker);
  writeFileSync(marker, "{");
  assert.equal((await rooms.heartbeat("work")).heldBy, "unknown", "an unreadable viewer mark cannot authorize a stop");
  writeFileSync(marker, original);
  await release();
  assert.equal((await rooms.heartbeat("work")).state, "stopped_idle");
});

test("set size=WxH gives the room that window size, the same WxH loft takes; it replaces the size a device or flags gave, keeping the rest", async () => {
  const { rooms } = make();
  await rooms.init("m");
  await rooms.set("m", { device: "phone" });
  assert.deepEqual(await rooms.set("m", { size: "1280x800" }), { name: "m", device: "phone", size: "1280x800" });
  const flags = await rooms.flags("m");
  assert.deepEqual(flags.filter((f) => f.startsWith("--window-size")), ["--window-size=1280,800"]);
  assert.ok(flags.includes("--touch-events=enabled"), "the phone's other flags stay");
  for (const bad of ["1280,800", "big", "99x99", "12800x800"]) assert.equal(await code(() => rooms.set("m", { size: bad })), "bad_size", bad);
});

test("autostart names Homebrew's stable node, not the versioned one an upgrade removes; doctor flags an agent whose node is gone", async () => {
  assert.equal(stableNode("/opt/homebrew/Cellar/node/26.8.2/bin/node"), "/opt/homebrew/opt/node/bin/node");
  assert.equal(stableNode("/usr/local/Cellar/node@22/22.1.0/bin/node"), "/usr/local/opt/node@22/bin/node");
  assert.equal(stableNode("/Users/x/.nvm/versions/node/v24/bin/node"), "/Users/x/.nvm/versions/node/v24/bin/node");
  const home = tmpHome(), runtime = fakeRuntime();
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, launchAgents: join(home, "LaunchAgents") });
  await rooms.init("work");
  assert.equal((await rooms.doctor("work")).checks.find((c) => c.id === "autostart").status, "skip");
  const agent = await rooms.autostart("work");
  const idle = (await rooms.doctor("work")).checks.find((c) => c.id === "autostart");
  assert.deepEqual([idle.status, idle.remedy], ["warn", `launchctl bootstrap gui/$(id -u) ${agent.path}`], "written but not loaded: nothing watches the room yet");
  assert.match(idle.detail, /isn't running, so nothing restarts the room/);
  await rooms.claimWatch("work");
  assert.equal((await rooms.doctor("work")).checks.find((c) => c.id === "autostart").status, "pass");
  writeFileSync(agent.path, readFileSync(agent.path, "utf8").replace(/<string>[^<]*node<\/string>/, "<string>/opt/homebrew/Cellar/node/0.0.1/bin/node</string>"));
  const c = (await rooms.doctor("work")).checks.find((x) => x.id === "autostart");
  assert.deepEqual([c.status, c.remedy], ["warn", "rooms autostart work on"]);
  assert.match(c.detail, /\/opt\/homebrew\/Cellar\/node\/0\.0\.1\/bin\/node, which is gone/);
});

// ---------- a hung room ----------
// A guest out of memory answers nothing: not CDP, not the stop.
const hungRoom = async ({ killable = true, helper = null } = {}) => {
  const runtime = fakeRuntime();
  let answering = true, asked = 0;
  const fetch = async (url, init) => {
    asked++;
    if (answering) return { ok: true, status: 200, json: async () => ({ Browser: "Chromium/150.0", webSocketDebuggerUrl: "ws://x/devtools/browser/abc" }) };
    // As a hung relay does: accept the connection and never answer.
    return new Promise((res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("The operation was aborted due to timeout"))));
  };
  const home = tmpHome();
  let connects = 0;
  const signals = [];
  if (helper) runtime.helperPid = (cname) => (runtime.containers.get(cname)?.running ? helper : null);
  // Ending the helper ends the VM, so the container reads stopped.
  const signal = (pid, sig) => { signals.push([pid, sig]); if (pid === helper) runtime.containers.get("rooms-work").running = false; };
  const rooms = createRooms({ home, runtime, fetch, signal, sleep: async () => {}, image: "rooms-chrome:test", portBase: 9300, physicalMemory: 64 * 2 ** 30, connect: async () => { connects++; return new Promise(() => {}); } });
  await rooms.init("work");
  await rooms.up("work");
  answering = false;
  const exec = runtime.exec;
  runtime.exec = (argv, opts) => {
    if (argv[0] === "stop") { runtime.calls.push(argv); runtime.stopOpts = opts; return { code: 1, stdout: "", stderr: "timed out" }; }
    if (argv[0] === "kill") { runtime.calls.push(argv); if (killable) runtime.containers.get(argv.at(-1)).running = false; return { code: killable ? 0 : 1, stdout: "", stderr: "" }; }
    return exec(argv);
  };
  return { home, runtime, rooms, signals, connects: () => connects, asked: () => asked };
};

test("down on a room that answers nothing skips the clean close, kills the container the stop left running, and ends down", async () => {
  const { home, runtime, rooms, connects } = await hungRoom();
  const r = await rooms.down("work");
  assert.deepEqual(r, { name: "work", state: "down" });
  assert.equal(connects(), 0, "no CDP connection to a browser that doesn't answer its health check");
  const order = runtime.calls.map((c) => c[0]).filter((c) => ["stop", "kill", "delete"].includes(c));
  assert.deepEqual(order, ["stop", "kill", "delete"]);
  assert.ok(runtime.stopOpts?.timeoutMs <= 45000, "the stop is given less than the runtime's two minutes");
  assert.equal(runtime.containers.has("rooms-work"), false);
  assert.equal((await rooms.events("work")).at(-1).event, "down");
  assert.ok(existsSync(join(home, "profiles", "work")));
});

test("a guest that ignores the stop and the kill is ended through its container's runtime helper, and only that process", async () => {
  const { runtime, rooms, signals } = await hungRoom({ killable: false, helper: 4242 });
  assert.deepEqual(await rooms.down("work"), { name: "work", state: "down" });
  assert.deepEqual(signals, [[4242, "SIGTERM"]]);
  assert.equal(runtime.containers.has("rooms-work"), false);
  assert.equal((await rooms.events("work")).at(-1).event, "down");
});

test("down never says down while the container still runs: stop_failed, and nothing is logged or cleared", async () => {
  const { home, runtime, rooms } = await hungRoom({ killable: false });
  assert.equal(await code(() => rooms.down("work")), "stop_failed");
  assert.equal(runtime.containers.get("rooms-work").running, true);
  assert.equal(runtime.calls.some((c) => c[0] === "delete"), false);
  assert.equal((await rooms.events("work")).at(-1).event, "up");
  assert.ok(existsSync(join(home, "control", "work", "owner.json")));
});

test("container is found in Homebrew's folders when PATH lacks them, as under launchd", () => {
  const has = (...paths) => (p) => paths.includes(p);
  assert.equal(containerBin({ PATH: "/usr/bin:/bin" }, has("/opt/homebrew/bin/container")), "/opt/homebrew/bin/container");
  assert.equal(containerBin({ PATH: "/usr/bin:/x/bin" }, has("/x/bin/container", "/opt/homebrew/bin/container")), "/x/bin/container", "PATH first");
  assert.equal(containerBin({}, has("/usr/local/bin/container")), "/usr/local/bin/container");
  assert.equal(containerBin({ PATH: "/usr/bin" }, () => false), "container", "not installed: the bare name, so available() says so");
});

test("status of a room that doesn't answer says it may recover and how to check again; an up room carries the guard's memory", async () => {
  let healthy = true, memory = null;
  const base = fakeFetch(() => healthy);
  const fetch = async (url, o) => url.endsWith("/rooms/memory") ? { ok: !!memory, status: memory ? 200 : 404, json: async () => memory ?? {} } : base(url, o);
  const { rooms } = make({ fetch });
  await rooms.init("work");
  await rooms.up("work");
  assert.equal("memory" in await rooms.status("work"), false, "an older image has no guard");
  memory = { totalMb: 3072, availableMb: 900, ended: 1, last: { at: "2026-11-11T20:00:00.000Z", mb: 1200, availableMb: 200 } };
  assert.deepEqual((await rooms.status("work")).memory, memory);
  healthy = false;
  const s = await rooms.status("work");
  assert.equal(s.state, "unhealthy");
  assert.equal(s.remedy, "it may recover: check again with rooms status work, or restart it now: rooms down work && rooms up work");
  await rooms.claimWatch("work");
  assert.match((await rooms.status("work")).remedy, /^it may recover: its watcher restarts it within two minutes; check again with rooms status work/);
});

test("a room starts in the Mac's appearance, status shows it, and a later start follows a change", async () => {
  let look = "dark";
  const home = tmpHome(), runtime = fakeRuntime();
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, appearance: () => look });
  await rooms.init("work");
  await rooms.up("work");
  const file = join(home, "control", "work", "appearance");
  assert.equal(readFileSync(file, "utf8"), "dark\n");
  assert.equal((await rooms.status("work")).appearance, "dark");
  look = "light";
  assert.equal((await rooms.status("work")).appearance, "dark", "what the room runs with, not what the Mac shows now");
  await rooms.down("work");
  await rooms.up("work");
  assert.equal(readFileSync(file, "utf8"), "light\n");
  // No reader (a library user): light.
  const plain = make();
  await plain.rooms.init("work");
  await plain.rooms.up("work");
  assert.equal(readFileSync(join(plain.home, "control", "work", "appearance"), "utf8"), "light\n");
});

// One size drives the room's screen, its window and the viewer, as `loft up WxH` sizes its
// display: the screen used to stay 1440x900 whatever size= said, so a larger window hung off it.
test("a room's screen is its size: written at each start from size, else its device's window, else 1440x900; status shows it", async () => {
  const { rooms, home } = make();
  const file = join(home, "control", "work", "size");
  await rooms.init("work");
  await rooms.up("work");
  assert.equal(readFileSync(file, "utf8"), "1440x900\n");
  assert.equal((await rooms.status("work")).size, "1440x900");
  await rooms.down("work");
  await rooms.set("work", { device: "phone" });
  await rooms.up("work");
  assert.equal(readFileSync(file, "utf8"), "412x915\n", "the phone's screen is its window");
  await rooms.down("work");
  await rooms.set("work", { size: "2560x1440" });
  await rooms.up("work");
  assert.equal(readFileSync(file, "utf8"), "2560x1440\n");
  assert.equal((await rooms.status("work")).size, "2560x1440");
});

test("size= takes loft's range, 640x480 to 5120x2880", async () => {
  const { rooms } = make();
  await rooms.init("m");
  for (const ok of ["640x480", "5120x2880"]) assert.equal((await rooms.set("m", { size: ok })).size, ok);
  for (const bad of ["639x480", "640x479", "5121x2880", "5120x2881"]) assert.equal(await code(() => rooms.set("m", { size: bad })), "bad_size", bad);
});

// ---------- growing ----------
// The memory guard's count of tabs it ended is the sign a room is too small.
const growRoom = async (settings, memory) => {
  const home = tmpHome(), runtime = fakeRuntime();
  const state = { memory, answers: true, closedAt: -1 };
  const runs = () => runtime.calls.filter((c) => c[0] === "run").length;
  const fetch = async (url) => {
    // Browser.close ends the browser until the next container.
    if (!state.answers || state.closedAt === runs()) throw new Error("ECONNREFUSED");
    if (String(url).endsWith("/rooms/memory")) return state.memory ? { ok: true, status: 200, json: async () => state.memory } : { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ Browser: "Chromium/150.0", webSocketDebuggerUrl: "ws://x/devtools/browser/abc" }) };
  };
  const rooms = createRooms({ home, runtime, fetch, sleep: async () => {}, image: "rooms-chrome:test", portBase: 9300, physicalMemory: 64 * 2 ** 30, connect: async () => ({ send: async (m) => { if (m === "Browser.close") state.closedAt = runs(); }, close() {} }) });
  await rooms.init("work");
  await rooms.set("work", settings);
  await rooms.up("work");
  const given = () => { const run = runtime.calls.filter((c) => c[0] === "run").at(-1); return run[run.indexOf("--memory") + 1]; };
  return { rooms, runtime, state, given };
};

test("a room whose guard had to end tabs starts 1G larger next time, up to its grow limit, and says so", async () => {
  const { rooms, state, given } = await growRoom({ memory: "4G", grow: "5500M" }, { totalMb: 4048, availableMb: 300, ended: 2, last: null });
  assert.equal(given(), "4G");
  assert.deepEqual(await rooms.down("work"), { name: "work", state: "down", grew: { from: "4G", to: "5G", ended: 2 } });
  const e = (await rooms.events("work")).find((x) => x.event === "grew");
  assert.deepEqual([e.from, e.to, e.ended], ["4G", "5G", 2]);
  await rooms.up("work");
  assert.equal(given(), "5G");
  await rooms.down("work"); // still ending tabs: the limit, not another whole step
  await rooms.up("work");
  assert.equal(given(), "5500M");
  assert.deepEqual(await rooms.down("work"), { name: "work", state: "down" }, "at its limit a room grows no more");
  state.memory = { totalMb: 5500, availableMb: 3000, ended: 0, last: null };
  assert.deepEqual(await rooms.set("work", { grow: "off" }), { name: "work", memory: "5500M" });
});

test("a room grows only when told it may, and only when its guard ended a tab", async () => {
  const none = await growRoom({ memory: "4G" }, { totalMb: 4048, availableMb: 300, ended: 3, last: null });
  assert.deepEqual(await none.rooms.down("work"), { name: "work", state: "down" });
  const calm = await growRoom({ memory: "4G", grow: "8G" }, { totalMb: 4048, availableMb: 3000, ended: 0, last: null });
  assert.deepEqual(await calm.rooms.down("work"), { name: "work", state: "down" });
  const old = await growRoom({ memory: "4G", grow: "8G" }, null); // an image from before the guard
  assert.deepEqual(await old.rooms.down("work"), { name: "work", state: "down" });
  assert.equal(await code(() => none.rooms.set("work", { grow: "lots" })), "bad_memory");
  assert.equal(await code(() => none.rooms.set("work", { memory: "4G", grow: "2G" })), "bad_grow");
});

test("tabs the room's kernel ended count as the guard's do", async () => {
  const { rooms, given } = await growRoom({ memory: "2G", grow: "4G" }, { totalMb: 2000, availableMb: 900, ended: 0, last: null, oomKills: 2 });
  assert.deepEqual((await rooms.down("work")).grew, { from: "2G", to: "3G", ended: 2 });
  await rooms.up("work");
  assert.equal(given(), "3G");
});

test("a room that hung out of memory still grows: its watcher remembers what the guard last said", async () => {
  const { rooms, state, given } = await growRoom({ memory: "2G", grow: "4G" }, { totalMb: 2000, availableMb: 250, ended: 1, last: null });
  assert.equal((await rooms.heartbeat("work")).state, "up");
  state.answers = false; // the guest stops answering; nothing can be asked at down
  assert.deepEqual((await rooms.down("work")).grew, { from: "2G", to: "3G", ended: 1 });
  state.answers = true;
  await rooms.up("work");
  assert.equal(given(), "3G");
});
