#!/usr/bin/env node
// Runs `rooms watch <name> --start` as launchd does, with a stub `container` first on PATH and
// this process answering for the rooms' relays, and prints how many of these failed:
//   reboot   the container service is off: the watcher starts it and its room comes up
//   refused  the service can't be started: the watcher stays alive and tells the user once
//   idle     another up room, unused for two hours and with no watcher, stops; its own stays up
//   build    a day with no newer Chromium builds nothing
//   builder  a build that does run deletes the builder after it
//   node bench/watch.mjs [-v]     no container, no browser, nothing outside a temp folder
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dirname, "..", "rooms.mjs");
const root = mkdtempSync(join(tmpdir(), "rooms-watch-"));
const DAY = 24 * 3600000;
const CONTAINER = `#!/bin/bash
echo "$*" >> "$S/log"
if [[ "$1 $2" == "system start" ]]; then [[ -e "$S/refused" ]] && exit 1; touch "$S/service"; exit 0; fi
[[ "$1" == "--version" ]] && exit 0
[[ -e "$S/service" ]] || { echo 'Error: failed to list containers (cause: "XPC connection error: Connection invalid")
Ensure container system service has been started with \`container system start\`.' >&2; exit 1; }
case "$1" in
  list) out=; for c in $(ls "$S/c"); do out="$out,{\\"configuration\\":{\\"id\\":\\"$c\\"},\\"status\\":{\\"state\\":\\"running\\"}}"; done; echo "[\${out#,}]" ;;
  run) case "$*" in *"apt-cache policy"*) echo "  Candidate: 156.0.8078.73-1" ;; *"--entrypoint chromium"*) echo "Chromium 156.0.8078.73" ;; *) touch "$S/c/$4" ;; esac ;;
  stop|kill|delete) rm -f "$S/c/\${!#}" ;;
  image) [[ "$2" == inspect ]] && echo '[{"configuration":{"descriptor":{"digest":"sha256:a"}},"variants":[]}]' ;;
  inspect) echo '[{"configuration":{"image":{"descriptor":{"digest":"sha256:a"}}}}]' ;;
esac
exit 0
`;

// One home with rooms "own" and "other"; idle is how long each says nothing has used it.
async function world({ idle = {} } = {}) {
  const dir = mkdtempSync(join(root, "w-")), home = join(dir, "home"), bin = join(dir, "bin"), S = join(dir, "state");
  for (const d of [bin, join(S, "c"), join(home, "run")]) mkdirSync(d, { recursive: true });
  const put = (name, body) => { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); };
  put("container", CONTAINER);
  put("osascript", `#!/bin/bash\necho "notify $*" >> "$S/log"\n`);
  for (const n of ["caffeinate", "launchctl", "tmutil", "defaults", "open"]) put(n, "#!/bin/bash\nexit 0\n");
  const env = { ...process.env, ROOMS_HOME: home, S, PATH: `${bin}:/usr/bin:/bin` };
  for (const n of ["own", "other"]) spawnSync(process.execPath, [CLI, "init", n], { env });
  // Each room gets a free port, since the user's own rooms may hold the default ones.
  const servers = [], file = join(home, "rooms.json"), reg = JSON.parse(readFileSync(file, "utf8"));
  for (const [n, r] of Object.entries(reg.rooms)) {
    const up = () => existsSync(join(S, "c", `rooms-${n}`));
    const s = createServer((q, a) => { if (!up()) return q.destroy(); a.end(JSON.stringify(q.url.endsWith("/rooms/activity") ? { idleMs: idle[n] ?? 0 } : { Browser: "Chromium/156.0" })); });
    await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
    r.cdp.port = s.address().port;
    servers.push(s);
  }
  writeFileSync(file, JSON.stringify(reg), { mode: 0o600 });
  const log = () => (existsSync(join(S, "log")) ? readFileSync(join(S, "log"), "utf8") : "");
  const updated = () => JSON.parse(readFileSync(join(home, "run", "update.json"), "utf8"));
  return {
    S, log, updated,
    service: () => writeFileSync(join(S, "service"), ""),
    room: (n) => writeFileSync(join(S, "c", `rooms-${n}`), ""),
    has: (n) => existsSync(join(S, "c", `rooms-${n}`)),
    checked: (x) => writeFileSync(join(home, "run", "update.json"), JSON.stringify(x)),
    // Runs the watcher until `done` holds, or it ends, or 10 s pass; says whether it was still alive.
    async watch(done) {
      const p = spawn(process.execPath, [CLI, "watch", "own", "--start"], { env, stdio: "ignore" });
      let ended = false;
      p.once("exit", () => { ended = true; });
      for (let t = Date.now(); !ended && !done() && Date.now() - t < 10000;) await new Promise((r) => setTimeout(r, 50));
      const alive = !ended;
      if (alive) { p.kill("SIGTERM"); await new Promise((r) => (ended ? r() : p.once("exit", r))); }
      return alive;
    },
    close: () => { for (const s of servers) { s.closeAllConnections(); s.close(); } },
  };
}
const today = () => ({ checkedAt: new Date().toISOString() });

const cases = {
  async reboot() {
    const w = await world();
    w.checked(today());
    return [w, await w.watch(() => w.has("own")) && w.has("own")];
  },
  async refused() {
    const w = await world();
    writeFileSync(join(w.S, "refused"), "");
    const alive = await w.watch(() => /^notify /m.test(w.log()));
    return [w, alive && w.log().match(/^notify /gm)?.length === 1 && !/^build /m.test(w.log())];
  },
  async idle() {
    const w = await world({ idle: { other: 2 * 3600000 } });
    w.service(); w.room("own"); w.room("other"); w.checked(today());
    return [w, await w.watch(() => !w.has("other")) && !w.has("other") && w.has("own")];
  },
  async build() {
    const w = await world();
    w.service(); w.room("own");
    const at = () => { try { return Date.parse(w.updated().checkedAt); } catch { return 0; } };
    await w.watch(() => at());
    const { recipe } = w.updated(), before = w.log().length;
    w.checked({ recipe, checkedAt: new Date(Date.now() - 2 * DAY).toISOString() });
    await w.watch(() => Date.now() - at() < DAY);
    return [w, Date.now() - at() < DAY && !/^build /m.test(w.log().slice(before))];
  },
  async builder() {
    const w = await world();
    w.service(); w.room("own");
    await w.watch(() => /^builder /m.test(w.log()));
    return [w, /^build [^\n]*\n(.*\n)?builder delete --force$/m.test(w.log())];
  },
};
let failed = 0;
try {
  for (const [name, f] of Object.entries(cases)) {
    const [w, ok] = await f();
    w.close();
    if (!ok) failed++;
    console.error(`${ok ? "ok    " : "FAILED"} ${name}`);
    if (!ok && process.argv.includes("-v")) console.error(w.log());
  }
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(failed);
