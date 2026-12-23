import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// 这里只验证真实桥接模块的协议与生命周期；模拟回包不是固件执行验收。
function load(path, imports = {}) {
  const source = readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  runInNewContext(code, { exports, require: name => imports[name], crypto: webcrypto, Uint8Array, AbortController, TextEncoder, setTimeout, clearTimeout, Date, Map, Promise });
  return exports;
}
const contract = load("studio/contract.ts");
const bridge = load("posDevBridge.ts", { "./browserSimulatorRuntime": {}, "./simulatorLocation": { createSimulatedLocation: () => ({ name: "London" }) } });
const { StudioSimulatorSession } = load("studio/session.ts", { "../posDevBridge": bridge, "./contract": contract });
const bytes = new TextEncoder().encode("signed archive boundary fixture");
const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
const request = { channel: contract.STUDIO_SIMULATOR_CHANNEL, type: "run", runId: "one", boardId: "mofei-480x800", appId: "app.example.studio", version: "1.0.0", packageDigest: digest, bytes };

function fixture(onCommand, timeoutMs) {
  const listeners = new Set(), errors = new Set(), calls = [], snapshots = [];
  let openObserved;
  const opened = new Promise(resolve => { openObserved = resolve; });
  const emit = result => { for (const handler of listeners) handler(`POS_APP:${result.requestId}:${JSON.stringify({ schemaVersion: 1, ...result })}\n`); };
  const host = {
    async subscribeSerialLog(handler) { listeners.add(handler); return () => listeners.delete(handler); },
    async subscribeSimulatorError(handler) { errors.add(handler); return () => errors.delete(handler); },
    async chooseFirmware(board) { calls.push(["firmware", board]); return "firmware.bin"; },
    async stopSim() { calls.push(["stop"]); return "stopped"; },
    async stageStudioPackage(board, path, actual) { calls.push(["write", board, path]); assert.deepEqual(actual, bytes); },
    async startSim() { calls.push(["start"]); return "started"; },
    async resetSdImage(board) { calls.push(["reset-sd", board]); },
    async writeSdFile(board, path, _bytes, reserve) { calls.push(["put", board, path, reserve]); },
    async deleteSdPath(board, path) { calls.push(["remove", board, path]); },
    async listSdDirectory(_board, path) {
      return { entries: path === "/" ? [{ name: "Photos", kind: "directory", size: 0 }] : [{ name: "旅行.jpg", kind: "file", size: 7 }] };
    },
    async sendSerialLine(line) {
      calls.push(["serial", line]);
      const [, , requestId, operation] = line.split(":");
      onCommand?.(operation, requestId, emit);
      emit({ requestId, operation, state: "completed", terminal: true, ok: true, appId: request.appId, version: request.version, packageDigest: digest, capabilities: { install: true, open: true } });
      if (operation === "open") openObserved(requestId);
      if (operation === "open" && !onCommand) emit({ requestId, operation: "runtime", state: "running", terminal: false, ok: true, appId: request.appId, version: request.version, packageDigest: digest });
    },
  };
  const session = new StudioSimulatorSession(host, (runId, snapshot) => snapshots.push({ runId, ...snapshot }), timeoutMs);
  return { session, snapshots, calls, emit, listeners, errors, opened, host };
}

test("Studio stages exact archive then waits for guest capabilities/install/open", async () => {
  const f = fixture();
  await f.session.run(request);
  assert.equal(f.snapshots.at(-1).status, "running");
  assert.deepEqual(f.calls.map(call => call[0]), ["firmware", "stop", "write", "start", "serial", "serial", "serial"]);
  assert.equal(f.calls.find(call => call[0] === "write")[2], `/PandaDev/${digest.slice(7)}.pap`);
  assert.equal(f.snapshots.at(-1).packageSha256, digest);
  await f.session.dispose();
  assert.equal(f.listeners.size, 0);
  assert.equal(f.errors.size, 0);
});

test("callback failure arriving before open resolves remains failed and retains actual error", async () => {
  const f = fixture((operation, requestId, emit) => {
    if (operation === "open") emit({ requestId, operation: "runtime", state: "failed", terminal: true, ok: false, appId: request.appId, version: request.version, packageDigest: digest, error: "src/main.lua:17: callback failure" });
  });
  await f.session.run(request);
  assert.equal(f.snapshots.at(-1).status, "failed");
  assert.match(f.snapshots.at(-1).diagnostics[0].message, /main.lua:17/);
  await f.session.dispose();
});

test("open acknowledgement alone stays preparing until the same Runtime owner reports running", async () => {
  const f = fixture(() => {});
  const pending = f.session.run(request);
  const requestId = await f.opened;
  assert.equal(f.snapshots.at(-1).status, "preparing");
  f.emit({ requestId, operation: "runtime", state: "running", ok: true, terminal: false, appId: request.appId, version: request.version, packageDigest: digest });
  await pending;
  assert.equal(f.snapshots.at(-1).status, "running");
  await f.session.dispose();
});

test("unrelated runtime identity cannot change active package status", async () => {
  const f = fixture();
  await f.session.run(request);
  const command = f.calls.filter(call => call[0] === "serial").at(-1)[1];
  const requestId = command.split(":")[2];
  f.emit({ requestId, operation: "runtime", state: "failed", ok: false, terminal: true, appId: request.appId, version: "2.0.0", packageDigest: digest, error: "wrong app version" });
  assert.equal(f.snapshots.at(-1).status, "running");
  f.emit({ requestId, operation: "runtime", state: "stopped", ok: true, terminal: true, appId: request.appId, version: request.version, packageDigest: digest });
  assert.equal(f.snapshots.at(-1).status, "stopped");
  await f.session.dispose();
});

test("digest mismatch fails before any firmware or SD mutation", async () => {
  const f = fixture();
  await f.session.run({ ...request, packageDigest: "sha256:" + "0".repeat(64) });
  assert.equal(f.snapshots.at(-1).status, "failed");
  assert.match(f.snapshots.at(-1).diagnostics[0].message, /digest_mismatch/);
  assert.deepEqual(f.calls, []);
  await f.session.dispose();
});

test("a terminal install receipt for different bytes cannot qualify running", async () => {
  const f = fixture((operation, requestId, emit) => {
    if (operation === "install") emit({ requestId, operation, state: "completed", terminal: true, ok: true, appId: request.appId, version: request.version, packageDigest: "sha256:" + "0".repeat(64) });
  });
  await f.session.run(request);
  assert.equal(f.snapshots.at(-1).status, "failed");
  assert.match(f.snapshots.at(-1).diagnostics[0].message, /installed_identity_mismatch/);
  assert.equal(f.calls.filter(call => call[0] === "serial").some(call => call[1].includes(":open:")), false);
  await f.session.dispose();
});

test("unsupported X4 is unavailable instead of reusing a Mofei guest", async () => {
  const f = fixture();
  await f.session.run({ ...request, boardId: "x4-pro-480x800" });
  assert.equal(f.snapshots.at(-1).status, "unavailable");
  assert.deepEqual(f.calls, [["stop"]]);
  await f.session.dispose();
});

test("reset releases subscriptions and stops the real host", async () => {
  const f = fixture();
  await f.session.run(request);
  await f.session.stop();
  assert.equal(f.listeners.size, 0);
  assert.equal(f.calls.at(-1)[0], "stop");
  await f.session.dispose();
});

test("frame input rejects non-byte or malformed package identities", () => {
  assert.equal(contract.isStudioRunRequest(request), true);
  assert.equal(contract.isStudioRunRequest({ ...request, bytes: [] }), false);
  assert.equal(contract.isStudioRunRequest({ ...request, appId: "bad:command" }), false);
  assert.equal(contract.isStudioRunRequest({ ...request, channel: "other" }), false);
  assert.equal(contract.isStudioRunRequest({ ...request, bytes: new Uint8Array(2 * 1024 * 1024) }), true);
  assert.equal(contract.isStudioRunRequest({ ...request, bytes: new Uint8Array(2 * 1024 * 1024 + 1) }), false);
  assert.equal(contract.simulatorBoardForStudio("compact-240x416"), "s37uc");
});

test("Studio reports a finite missing-Running timeout instead of preparing forever", async () => {
  const f = fixture(() => {}, 35);
  await f.session.run(request);
  assert.equal(f.snapshots.at(-1).status, "failed");
  assert.match(f.snapshots.at(-1).diagnostics.at(-1).message, /pos_runtime_running_timeout/);
  assert.equal(f.snapshots.some(snapshot => snapshot.status === "running"), false);
  await f.session.dispose();
  assert.equal(f.listeners.size, 0);
  assert.equal(f.errors.size, 0);
});

test("Studio ignores malformed Runtime states before accepting the exact Running owner", async () => {
  const f = fixture(() => {});
  const pending = f.session.run(request);
  const requestId = await f.opened;
  const event = { requestId, operation: "runtime", state: "running", ok: true, terminal: false, appId: request.appId, version: request.version, packageDigest: digest };
  for (const invalid of [
    { terminal: undefined }, { terminal: true }, { ok: false }, { schemaVersion: 2 },
    { requestId: "old_owner" }, { packageDigest: "sha256:" + "0".repeat(64) },
    { state: "failed", ok: false, terminal: false, error: "malformed_failure" },
  ]) f.emit({ ...event, ...invalid });
  assert.equal(f.snapshots.at(-1).status, "preparing");
  f.emit(event);
  await pending;
  assert.equal(f.snapshots.at(-1).status, "running");
  await f.session.dispose();
});

test("Studio preserves late failed and stopped states against stale Running events", async (t) => {
  for (const state of ["failed", "stopped"]) await t.test(state, async () => {
    const f = fixture();
    await f.session.run(request);
    const requestId = await f.opened;
    const event = { requestId, operation: "runtime", appId: request.appId, version: request.version, packageDigest: digest };
    f.emit({ ...event, state, ok: state === "stopped", terminal: true, ...(state === "failed" ? { error: "callback_failure" } : {}) });
    assert.equal(f.snapshots.at(-1).status, state);
    f.emit({ ...event, state: "running", ok: true, terminal: false });
    assert.equal(f.snapshots.at(-1).status, state);
    await f.session.dispose();
  });
});

test("Studio replacement run rejects events from the previous exact package owner", async () => {
  const f = fixture();
  await f.session.run(request);
  const previousId = await f.opened;
  await f.session.run({ ...request, runId: "two" });
  const currentId = f.calls.filter(call => call[0] === "serial" && call[1].includes(":open:")).at(-1)[1].split(":")[2];
  assert.notEqual(currentId, previousId);
  f.emit({ requestId: previousId, operation: "runtime", state: "failed", ok: false, terminal: true, appId: request.appId, version: request.version, packageDigest: digest, error: "previous_failure" });
  assert.equal(f.snapshots.at(-1).runId, "two");
  assert.equal(f.snapshots.at(-1).status, "running");
  f.emit({ requestId: currentId, operation: "runtime", state: "failed", ok: false, terminal: true, appId: request.appId, version: request.version, packageDigest: digest, error: "current_failure" });
  assert.equal(f.snapshots.at(-1).status, "failed");
  assert.match(f.snapshots.at(-1).diagnostics.at(-1).message, /current_failure/);
  await f.session.dispose();
});

test("Studio stop cancels the Running wait and removes all listeners before late events", async () => {
  const f = fixture(() => {});
  const pending = f.session.run(request);
  const requestId = await f.opened;
  await f.session.stop();
  await pending;
  const count = f.snapshots.length;
  f.emit({ requestId, operation: "runtime", state: "running", ok: true, terminal: false, appId: request.appId, version: request.version, packageDigest: digest });
  assert.equal(f.snapshots.length, count);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.errors.size, 0);
  assert.equal(f.calls.at(-1)[0], "stop");
  await f.session.dispose();
});

test("Studio stop waits for a pending host start and prevents later serial admission", async () => {
  const f = fixture();
  let entered, release;
  const starting = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let running = false;
  f.host.startSim = async () => { entered(); await held; running = true; return "started"; };
  f.host.stopSim = async () => { f.calls.push(["stop"]); running = false; return "stopped"; };
  const pending = f.session.run(request);
  await starting;
  let stopped = false;
  const stopping = f.session.stop().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  release();
  await stopping;
  await pending;
  assert.equal(running, false);
  assert.equal(f.calls.some(call => call[0] === "serial"), false);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.errors.size, 0);
  assert.equal(f.snapshots.some(snapshot => snapshot.status === "running"), false);
  await f.session.dispose();
});

test("Studio stop preserves a durable persistence rejection and still releases listeners", async () => {
  const f = fixture();
  await f.session.run(request);
  f.host.stopSim = async () => { throw new Error("browser_sd_persistence_failed"); };
  await assert.rejects(f.session.stop(), /browser_sd_persistence_failed/);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.errors.size, 0);
  assert.equal(f.snapshots.some(snapshot => snapshot.status === "stopped"), false);
  assert.equal(f.snapshots.at(-1).status, "failed");
  assert.match(f.snapshots.at(-1).diagnostics.at(-1).message, /browser_sd_persistence_failed/);
  f.host.stopSim = async () => "stopped";
  await f.session.dispose();
});

test("Studio preserves actual completed capability refusal as unavailable", async () => {
  const f = fixture((operation, requestId, emit) => {
    if (operation === "capabilities") emit({ requestId, operation, state: "completed", ok: false, terminal: true, error: "package_v2_device_verifier_unavailable", capabilities: { install: false, open: false, transfer: false } });
  }, 35);
  await f.session.run(request);
  assert.equal(f.snapshots.at(-1).status, "unavailable");
  assert.match(f.snapshots.at(-1).diagnostics.at(-1).message, /package_v2_device_verifier_unavailable/);
  assert.equal(f.calls.filter(call => call[0] === "serial").length, 1);
  await f.session.dispose();
});

const sdRequest = { channel: contract.STUDIO_SIMULATOR_CHANNEL, type: "sd", requestId: "sd-1", boardId: "mofei-480x800" };

test("a matching Running after the running timeout recovers and removes that error", async () => {
  const f = fixture(() => {}, 35);
  await f.session.run(request);
  assert.equal(f.snapshots.at(-1).status, "failed");
  const requestId = await f.opened;
  const event = { requestId, operation: "runtime", state: "running", ok: true, terminal: false, appId: request.appId, version: request.version, packageDigest: digest };
  f.emit({ ...event, version: "9.9.9" });
  f.emit({ ...event, requestId: "old_owner" });
  assert.equal(f.snapshots.at(-1).status, "failed");
  f.emit(event);
  assert.equal(f.snapshots.at(-1).status, "running");
  assert.equal(f.snapshots.at(-1).diagnostics.length, 0);
  f.emit({ ...event, state: "failed", ok: false, terminal: true, error: "callback_failure" });
  f.emit(event);
  assert.equal(f.snapshots.at(-1).status, "failed");
  await f.session.dispose();
});

test("resetting the card aborts a run and never saves through a normal stop", async () => {
  const f = fixture(() => {});
  const pending = f.session.run(request);
  await f.opened;
  f.host.stopSim = async () => { throw new Error("browser_sd_persistence_failed"); };
  assert.equal((await f.session.sd({ ...sdRequest, action: "reset" })).length, 0);
  await pending;
  assert.deepEqual(f.calls.at(-1), ["reset-sd", "mofei"]);
  assert.equal(f.snapshots.at(-1).status, "stopped");
  assert.equal(f.listeners.size, 0);
  await assert.rejects(f.session.sd({ ...sdRequest, boardId: "x4-pro-480x800", action: "reset" }), /simulator_board_unavailable/);
});

test("test files stop the guest first, stay in their two folders and keep install headroom", async () => {
  const f = fixture();
  await f.session.run(request);
  const files = await f.session.sd({ ...sdRequest, action: "write", directory: "photos", name: "旅行.jpg", bytes });
  assert.deepEqual(f.calls.slice(-2), [["stop"], ["put", "mofei", "/Photos/旅行.jpg", 20 * 1024 * 1024]]);
  assert.equal(JSON.stringify(files), JSON.stringify([{ directory: "photos", name: "旅行.jpg", size: 7 }]));
  await f.session.sd({ ...sdRequest, action: "delete", directory: "study", name: "a.json" });
  assert.deepEqual(f.calls.at(-1), ["remove", "mofei", "/Study/a.json"]);
});

test("card requests reject other folders, path tricks and oversized files", () => {
  const write = { ...sdRequest, action: "write", directory: "photos", name: "a.jpg", bytes };
  assert.equal(contract.isStudioSdRequest(write), true);
  assert.equal(contract.isStudioSdRequest({ ...sdRequest, action: "reset" }), true);
  for (const change of [{ directory: "PandaApps" }, { directory: "constructor" }, { name: "../a" }, { name: ".hidden" }, { name: "a/b" }, { name: "" },
    { bytes: [] }, { bytes: new Uint8Array(contract.STUDIO_TEST_FILE_MAX_BYTES + 1) }, { action: "format" }, { channel: "other" }, { boardId: "other" }]) {
    assert.equal(contract.isStudioSdRequest({ ...write, ...change }), false, JSON.stringify(Object.keys(change)));
  }
});
