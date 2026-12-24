// Apple's container service doesn't come back by itself after a reboot. The login watcher and
// `rooms up` start it; everything else only says it is down. A watcher that can't start it, or
// can't start its room, stays alive and tries again, and tells the user once.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRooms, main, newCode } from "../rooms.mjs";
import { tmpHome, fakeRuntime, fakeFetch } from "./helpers.mjs";

const DOWN = "Error: internalError: \"failed to list containers\" (cause: \"interrupted: \"XPC connection error: Connection invalid\"\")\nEnsure container system service has been started with `container system start`.";

// The service is down until start(); `starts` says whether a start works, and `builds` what an image build did.
async function rebooted({ starts = true } = {}) {
  const home = tmpHome(), runtime = fakeRuntime(), exec = runtime.exec.bind(runtime), notes = [], state = { up: false, starts, tried: 0, builds: 0 };
  runtime.exec = (argv) => (state.up ? exec(argv) : { code: 1, stdout: "", stderr: DOWN });
  runtime.start = () => { state.tried++; state.up = state.starts; return state.up; };
  runtime.build = () => { state.builds++; return { code: 1, stderr: DOWN }; };
  const rooms = createRooms({ home, runtime, fetch: fakeFetch(), sleep: async () => {}, physicalMemory: 64 * 2 ** 30, notify: (_, b) => notes.push(b) });
  await rooms.init("work");
  return { home, runtime, rooms, notes, state };
}
const checkedNow = (home) => { mkdirSync(join(home, "run"), { recursive: true }); writeFileSync(join(home, "run", "update.json"), JSON.stringify({ checkedAt: new Date().toISOString() })); };
// Runs the login agent's command until its first beat is over, then asks it to stop.
async function firstBeat(rooms) {
  const lines = [], listeners = process.listenerCount("SIGTERM");
  let over = false;
  const done = main(["watch", "work", "--start"], rooms, (l) => lines.push(l), { tty: false }).finally(() => { over = true; });
  // Between beats the watcher listens for the signal twice: for the loop, and to cut its wait short.
  while (!over && process.listenerCount("SIGTERM") < listeners + 2) await new Promise((r) => setTimeout(r, 5));
  if (!over) process.emit("SIGTERM");
  return { exit: await done, lines: lines.join("\n") };
}

test("after a reboot the login watcher starts the container service and brings its room up", async () => {
  const { home, runtime, rooms, state, notes } = await rebooted();
  checkedNow(home);
  assert.equal((await firstBeat(rooms)).exit, 0);
  assert.equal(state.tried, 1);
  assert.equal(runtime.containers.get("rooms-work")?.running, true);
  assert.deepEqual(notes, []);
});

test("a watcher whose service won't start stays alive, tells the user once, builds nothing, and starts the room once it can", async () => {
  const { runtime, rooms, state, notes } = await rebooted({ starts: false });
  const r = await firstBeat(rooms);
  assert.equal(r.exit, 0, "ended by the signal, not by the error");
  assert.match(r.lines, /runtime_error/);
  await assert.rejects(rooms.heartbeat("work", { start: true }), { code: "runtime_error" });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /container service/);
  assert.equal(state.builds, 0, "a build can't work without the service, and a failed one waits a day");
  state.starts = true;
  assert.equal((await rooms.heartbeat("work", { start: true })).state, "restarted");
  assert.equal(runtime.containers.get("rooms-work").running, true);
});

test("a room stopped on purpose stays down when its watcher starts at login", async () => {
  const { home, runtime, rooms, state } = await rebooted();
  state.up = true;
  checkedNow(home);
  await rooms.up("work");
  await rooms.down("work");
  await firstBeat(rooms);
  assert.equal(runtime.containers.has("rooms-work"), false);
});

test("up starts the service too; status leaves it alone and says it is down", async () => {
  const { rooms, state } = await rebooted();
  await assert.rejects(rooms.status("work"), { code: "runtime_error" });
  assert.equal(state.tried, 0);
  assert.equal((await rooms.up("work")).state, "up");
  assert.equal(state.tried, 1);
});

test("new code on disk ends the watcher once it has held still for a beat and runs; broken or moving code doesn't", () => {
  const dir = tmpHome(), put = (body, at) => { writeFileSync(join(dir, "rooms.mjs"), body); utimesSync(join(dir, "rooms.mjs"), at, at); };
  put("", 1000);
  const changed = newCode(dir);
  assert.equal(changed(), false);
  put("process.exit(1)", 2000);
  assert.deepEqual([changed(), changed()], [false, false], "code that doesn't run is left alone");
  put("process.exit(0)", 3000);
  assert.deepEqual([changed(), changed()], [false, true]);
});
