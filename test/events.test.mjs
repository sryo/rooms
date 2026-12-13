// Each room's event log: one JSON line per thing that happened to it, in a host-owned file, so
// agents and people can see what happened and wait for what's next without a daemon.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createRooms, main } from "../rooms.mjs";
import { appendEvent, readEvents } from "../events.mjs";
import { tmpHome, fakeRuntime, fakeFetch } from "./helpers.mjs";

const make = () => {
  const home = tmpHome();
  const rooms = createRooms({ home, runtime: fakeRuntime(), fetch: fakeFetch(), sleep: async () => {}, physicalMemory: 64 * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  return { home, rooms };
};

test("up and down are logged in order, with a time, in the room's control folder", async () => {
  const { home, rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  await rooms.down("work");
  const events = await rooms.events("work");
  assert.deepEqual(events.map((e) => e.event), ["up", "down"]);
  assert.ok(events.every((e) => !Number.isNaN(Date.parse(e.at))));
  const file = join(home, "control", "work", "events.jsonl");
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("up logs how long it took from the start of up to CDP answering, in ms", async () => {
  let t = 1000;
  const rooms = createRooms({ home: tmpHome(), runtime: fakeRuntime(), fetch: fakeFetch(() => t >= 4000), sleep: async (ms) => { t += ms; }, now: () => t, physicalMemory: 64 * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  await rooms.init("work");
  await rooms.up("work");
  const up = (await rooms.events("work")).find((e) => e.event === "up");
  assert.equal(up.ms, 3000);
});

test("rooms logs --up-ms N prints the median ms of the last N ups that logged one", async () => {
  const { rooms } = make();
  await rooms.init("work");
  await rooms.logEvent("work", "up", { browser: "Chromium/149.0" }); // from before up logged ms
  for (const ms of [9000, 2000, 4000, 3000]) await rooms.logEvent("work", "up", { browser: "Chromium/150.0", ms });
  await rooms.logEvent("work", "down", {});
  const lines = [];
  assert.equal(await main(["logs", "work", "--up-ms", "3"], rooms, (l) => lines.push(l), { tty: false }), 0);
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ name: "work", ups: 3, medianMs: 3000 }]);
  lines.length = 0;
  await main(["logs", "work", "--up-ms"], rooms, (l) => lines.push(l), { tty: false });
  assert.deepEqual(JSON.parse(lines[0]), { name: "work", ups: 4, medianMs: 3500 });
});

test("the log is capped: past its size the older half moves aside once, and reading sees both", () => {
  const dir = tmpHome(), file = join(dir, "events.jsonl");
  for (let i = 0; i < 40; i++) appendEvent(file, "tick", { i }, { maxBytes: 400 });
  assert.ok(existsSync(file + ".1"));
  assert.ok(statSync(file).size <= 400 + 100);
  const seen = readEvents(file).map((e) => e.i);
  assert.equal(seen.at(-1), 39);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b));
});

test("rooms logs prints the log; --follow --until waits for an event and exits when it comes", async () => {
  const { rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  const lines = [];
  let ticks = 0;
  const waiting = main(["logs", "work", "--follow", "--until", "handoff.ended"], rooms, (l) => lines.push(l), {
    tty: false,
    sleep: async () => { if (++ticks === 2) await rooms.logEvent("work", "handoff.ended", { origin: "https://a.test" }); },
  });
  assert.equal(await waiting, 0);
  assert.deepEqual(lines.map((l) => JSON.parse(l).event), ["up", "handoff.ended"]);
});

test("the watcher logs a restart after a crash and an idle stop", async () => {
  let failNext = 0, idleMs = 0;
  const fetch = async (url) => { if (failNext > 0) { failNext--; throw new Error("ECONNREFUSED"); } return { ok: true, status: 200, json: async () => (url.endsWith("/rooms/activity") ? { idleMs } : { Browser: "Chromium/150.0" }) }; };
  const rooms = createRooms({ home: tmpHome(), runtime: fakeRuntime(), fetch, sleep: async () => {}, physicalMemory: 64 * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  await rooms.init("work");
  await rooms.set("work", { idle: "1m" });
  await rooms.up("work");
  failNext = 1; // one failed probe; the restart's own probes answer
  assert.equal((await rooms.heartbeat("work", { after: 1 })).state, "restarted");
  idleMs = 120000;
  await rooms.heartbeat("work");
  const names = (await rooms.events("work")).map((e) => e.event);
  assert.ok(names.includes("crashed"), names.join(","));
  assert.equal(names.at(-1), "idle-down");
  assert.ok(names.indexOf("crashed") < names.lastIndexOf("up"));
});

// control/<name>/viewing/<targetId>.json marks the tab the user holds; perch refuses it to agents.
const viewing = (home, targetId) => { try { return JSON.parse(readFileSync(join(home, "control", "work", "viewing", `${targetId}.json`), "utf8")); } catch { return null; } };

test("while the viewer is open the user holds its tab; signin logs handoff.started, then handoff.ended once signed in", async () => {
  const { home, rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  await rooms.siteAdd("work", "https://app.a.test/home");
  let signedIn, closeViewer, closed = false;
  const viewer = async (name, opts) => { signedIn = opts.onSignedIn; return { url: "http://127.0.0.1:1/v/x/", targetId: "T9", close: () => { closed = true; } }; };
  const running = main(["signin", "work", "https://app.a.test/home", "--no-open"], rooms, () => {}, { tty: false, viewer, untilClosed: () => new Promise((r) => { closeViewer = r; }) });
  while (!closeViewer) await new Promise((r) => setTimeout(r, 5));
  assert.equal(viewing(home, "T9").pid, process.pid);
  let names = (await rooms.events("work")).map((e) => e.event);
  assert.equal(names.at(-1), "handoff.started");
  assert.equal((await rooms.events("work")).at(-1).origin, "https://app.a.test");
  await signedIn("https://app.a.test/dashboard");
  const ended = (await rooms.events("work")).at(-1);
  assert.deepEqual([ended.event, ended.reason, ended.tab], ["handoff.ended", "signed_in", "room:work:T9"]);
  assert.equal(viewing(home, "T9"), null, "agents get the tab back once signed in");
  closeViewer();
  assert.equal(await running, 0);
  assert.ok(closed);
  names = (await rooms.events("work")).map((e) => e.event);
  assert.equal(names.filter((n) => n === "handoff.ended").length, 1);
});

test("a plain view also holds the tab, and closing it ends the handoff", async () => {
  const { home, rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  let closeViewer;
  const viewer = async () => ({ url: "u", targetId: "T1", close: () => {} });
  const running = main(["view", "work", "--no-open"], rooms, () => {}, { tty: false, viewer, untilClosed: () => new Promise((r) => { closeViewer = r; }) });
  while (!closeViewer) await new Promise((r) => setTimeout(r, 5));
  assert.equal(viewing(home, "T1").pid, process.pid);
  closeViewer();
  await running;
  assert.equal(viewing(home, "T1"), null);
  const last = (await rooms.events("work")).at(-1);
  assert.deepEqual([last.event, last.reason], ["handoff.ended", "closed"]);
});

test("signin returns on its own once the site is signed in, so the terminal is free for the next command", async () => {
  const { home, rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  let signedIn, closed = false;
  const viewer = async (name, opts) => { signedIn = opts.onSignedIn; return { url: "u", targetId: "T9", close: () => { closed = true; } }; };
  const running = main(["signin", "work", "https://app.a.test/login", "--no-open"], rooms, () => {}, { tty: false, viewer, untilClosed: () => new Promise(() => {}) });
  while (!signedIn) await new Promise((r) => setTimeout(r, 5));
  await signedIn("https://app.a.test/dashboard");
  assert.equal(await running, 0);
  assert.ok(closed, "the viewer closes");
  assert.equal(viewing(home, "T9"), null);
});

test("a viewer whose terminal closes (SIGHUP) ends the handoff and gives the tab back", async () => {
  const { home, rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  let opened = false;
  const viewer = async () => { opened = true; return { url: "u", targetId: "T2", close: () => {} }; };
  const running = main(["view", "work", "--no-open"], rooms, () => {}, { tty: false, viewer });
  while (!opened || !viewing(home, "T2")) await new Promise((r) => setTimeout(r, 5));
  process.emit("SIGHUP", "SIGHUP");
  assert.equal(await running, 0);
  assert.equal(viewing(home, "T2"), null);
  assert.deepEqual(["handoff.ended", "closed"], (({ event, reason }) => [event, reason])((await rooms.events("work")).at(-1)));
  assert.equal(process.listenerCount("SIGINT"), 0, "no listener left behind");
});

test("from a terminal, signin and view hand the viewer to a background process and return at once with its URL", async () => {
  const { rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  const lines = [], calls = [];
  const detach = async (argv) => { calls.push(argv); return "http://127.0.0.1:5/v/t/"; };
  assert.equal(await main(["signin", "work", "https://app.a.test/login", "--no-open"], rooms, (l) => lines.push(l), { tty: true, detach }), 0);
  assert.deepEqual(calls[0], ["signin", "work", "https://app.a.test/login", "--no-open", "--foreground"]);
  assert.match(lines.join("\n"), /http:\/\/127\.0\.0\.1:5\/v\/t\//);
  assert.match(lines.join("\n"), /closes by itself once you're signed in/);
  assert.equal(await main(["view", "work"], rooms, () => {}, { tty: true, detach }), 0);
  assert.deepEqual(calls[1], ["view", "work", "--foreground"]);
  assert.equal(await main(["view", "gone"], rooms, () => {}, { tty: true, detach }), 1, "a room that isn't up fails before anything starts");
  assert.equal(calls.length, 2);
});

test("a viewer whose page nobody has open ends by itself and gives the tab back", async () => {
  const { home, rooms } = make();
  await rooms.init("work");
  await rooms.up("work");
  let abandoned;
  const viewer = async (name, opts) => { abandoned = opts.onAbandoned; return { url: "u", targetId: "T3", close: () => {} }; };
  const running = main(["view", "work", "--no-open"], rooms, () => {}, { tty: false, viewer, untilClosed: () => new Promise(() => {}) });
  while (!abandoned) await new Promise((r) => setTimeout(r, 5));
  abandoned();
  assert.equal(await running, 0);
  assert.equal(viewing(home, "T3"), null);
  assert.equal((await rooms.events("work")).at(-1).reason, "abandoned");
});

for (const fails of [false, true]) test("heartbeat respects a starting viewer and releases it after " + (fails ? "failure" : "close"), async () => {
  const fetch = async url => ({ ok: true, json: async () => url.endsWith("/rooms/activity") ? { idleMs: 7200000 } : { Browser: "Chromium/150.0" } });
  const rooms = createRooms({ home: tmpHome(), runtime: fakeRuntime(), fetch, sleep: async () => {}, physicalMemory: 64 * 2 ** 30, connect: async () => { throw new Error("no cdp"); } });
  await rooms.init("work");
  await rooms.up("work");
  let during;
  const viewer = async () => {
    during = await rooms.heartbeat("work");
    if (fails) throw new Error("viewer startup failed");
    return { url: "u", targetId: "T4", close() {} };
  };
  const code = await main(["view", "work", "--no-open"], rooms, () => {}, { tty: false, viewer, untilClosed: async () => {} });
  assert.equal(during.heldBy, "user");
  assert.equal(code === 0, !fails);
  assert.equal((await rooms.heartbeat("work")).state, "stopped_idle");
});

test("a viewer whose tab cannot be marked closes and releases its startup hold", async () => {
  const { rooms, home } = make();
  await rooms.init("work");
  await rooms.up("work");
  const hold = rooms.holdTab;
  rooms.holdTab = async (name, id) => {
    if (id === "T4") throw new Error("mark failed");
    return hold(name, id);
  };
  let closed = false;
  const viewer = async () => ({ url: "u", targetId: "T4", close() { closed = true; } });
  const code = await main(["view", "work", "--no-open"], rooms, () => {}, { tty: false, viewer });
  assert.notEqual(code, 0);
  assert.ok(closed);
  assert.equal(viewing(home, "T4"), null);
});

test("abandonment before the viewer returns releases the tab and logs the handoff in order", async () => {
  const { rooms, home } = make();
  await rooms.init("work");
  await rooms.up("work");
  const viewer = async (_, opts) => {
    await opts.onAbandoned();
    return { url: "u", targetId: "T4", close() {} };
  };
  await main(["view", "work", "--no-open"], rooms, () => {}, { tty: false, viewer, untilClosed: async () => {} });
  assert.equal(viewing(home, "T4"), null);
  assert.deepEqual((await rooms.events("work")).slice(-2).map(e => e.event), ["handoff.started", "handoff.ended"]);
});
