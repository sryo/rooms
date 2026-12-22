// Pins that listing every room asks the container tool once, however many rooms there are.
import test from "node:test";
import assert from "node:assert/strict";
import { createRooms } from "../rooms.mjs";
import { tmpHome, fakeRuntime, fakeFetch } from "./helpers.mjs";

test("listing rooms reads the container list once and still tells each room's state", async () => {
  const runtime = fakeRuntime();
  const rooms = createRooms({ home: tmpHome(), runtime, fetch: fakeFetch(), sleep: async () => {}, physicalMemory: 64 * 2 ** 30 });
  for (const name of ["a", "b", "c"]) await rooms.init(name);
  await rooms.up("b");
  runtime.calls.length = 0;
  assert.deepEqual((await rooms.list()).map((r) => [r.name, r.state]), [["a", "down"], ["b", "up"], ["c", "down"]]);
  assert.equal(runtime.calls.length, 1);
});

test("without the container tool every room is down", async () => {
  const rooms = createRooms({ home: tmpHome(), runtime: fakeRuntime({ missing: true }), fetch: fakeFetch() });
  await rooms.init("a");
  assert.deepEqual((await rooms.list()).map((r) => r.state), ["down"]);
});
