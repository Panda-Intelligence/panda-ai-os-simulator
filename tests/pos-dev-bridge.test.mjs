import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const source = readFileSync(new URL("src/posDevBridge.ts", root), "utf8")
  .replace(/^import[^\n]+\n/gm, "")
  .replace(/= browserSimulatorRuntimeHost/g, "= undefined");
const javascript = ts.transpileModule(`function createSimulatedLocation() { return {name:"London",timezone:"Europe%2FLondon",latitude:51.5074,longitude:-0.1278}; }\n${source}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const { createPosConsoleClient, createPosProgressDeadline, createPosRuntimeHealthMonitor, applyPosDevBuild, isPosDevBuild } = await import("data:text/javascript;base64," + Buffer.from(javascript).toString("base64"));
if (!globalThis.crypto) globalThis.crypto = webcrypto;

function consoleHost(respond) {
  const listeners = new Set(), calls = [];
  return {
    calls,
    async subscribeSerialLog(handler) { listeners.add(handler); return () => listeners.delete(handler); },
    async sendSerialLine(line) {
      calls.push(line);
      await respond(line, (value, fragmented = false) => {
        const message = typeof value === "string" ? value : `POS_APP:${value.requestId}:${JSON.stringify(value)}\n`;
        for (const listener of listeners) {
          if (fragmented) { listener(message.slice(0, 17)); listener(message.slice(17)); }
          else listener(message);
        }
      });
    },
    listenerCount() { return listeners.size; },
  };
}

test("console client waits for guest result and polls a queued operation by the same ID", async () => {
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    if (operation === "install") emit({ schemaVersion:1, requestId, operation, state:"queued", ok:true, terminal:false }, true);
    else emit({ schemaVersion:1, requestId, operation:"install", state:"completed", ok:true, terminal:true, appId:"ai.pandacat.app.test", version:"1.0.0" });
  });
  const result = await createPosConsoleClient(host, 2000)("install", "/PandaDev/" + "a".repeat(64) + ".pap");
  assert.equal(result.appId, "ai.pandacat.app.test");
  assert.equal(host.calls.length, 2);
  assert.equal(host.calls[0].split(":")[2], host.calls[1].split(":")[2]);
  assert.match(host.calls[1], /:status$/);
  assert.equal(host.listenerCount(), 0);
});

test("console send acknowledgement alone cannot be reported as successful installation", async () => {
  const host = consoleHost(async () => {});
  await assert.rejects(createPosConsoleClient(host, 35)("install", "/PandaDev/" + "a".repeat(64) + ".pap"), /install_timeout/);
  assert.equal(host.listenerCount(), 0);
});

test("console client reads a complete reply after an interleaved prefix for the same request", async () => {
  const host = consoleHost(async (line, emit) => {
    const requestId = line.split(":")[2];
    const result = { schemaVersion: 1, requestId, operation: "capabilities", state: "completed", terminal: true, ok: true, capabilities: { install: true, open: true } };
    emit(`POS_APP:${requestId}:{"schemaVersionPOS_APP:${requestId}:${JSON.stringify(result)}\n`, true);
  });
  const result = await createPosConsoleClient(host, 100)("capabilities");
  assert.deepEqual(result.capabilities, { install: true, open: true });
  assert.equal(host.calls.length, 1);
  assert.equal(host.listenerCount(), 0);
});

test("interleaved terminal guest failures propagate without waiting for the command deadline", async () => {
  const host = consoleHost(async (line, emit) => {
    const requestId = line.split(":")[2];
    const result = { schemaVersion: 1, requestId, operation: "install", state: "failed", terminal: true, ok: false, error: "package_v2_device_verifier_unavailable" };
    emit(`POS_APP:${requestId}:{"schemaVersion":1,"requestId":POS_APP:${requestId}:${JSON.stringify(result)}\n`);
  });
  await assert.rejects(createPosConsoleClient(host, 100)("install", "/PandaDev/" + "a".repeat(64) + ".pap"), /package_v2_device_verifier_unavailable/);
  assert.equal(host.calls.length, 1);
  assert.equal(host.listenerCount(), 0);
});

test("interleaved replies still require the matching request, operation, and terminal state", async () => {
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    const result = { schemaVersion: 1, requestId, operation: "install", state: "completed", terminal: true, ok: true };
    const prefix = `POS_APP:${requestId}:{"schemaVersionPOS_APP:${requestId}:`;
    if (operation === "install") {
      emit(`${prefix}${JSON.stringify({ ...result, requestId: "other_request" })}\n`);
      emit(`${prefix}${JSON.stringify({ ...result, operation: "open" })}\n`);
      emit(`${prefix}${JSON.stringify({ ...result, state: "queued", terminal: false })}\n`);
    } else emit(`${prefix}${JSON.stringify(result)}\n`);
  });
  const result = await createPosConsoleClient(host, 500)("install", "/PandaDev/" + "a".repeat(64) + ".pap");
  assert.equal(result.operation, "install");
  assert.equal(result.state, "completed");
  assert.equal(host.calls.length, 2);
  assert.equal(host.calls[0].split(":")[2], host.calls[1].split(":")[2]);
  assert.match(host.calls[1], /:status$/);
  assert.equal(host.listenerCount(), 0);
});

test("delayed capabilities replies repeat the read-only query without polling a nonexistent job", async () => {
  let attempts = 0;
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    assert.equal(operation, "capabilities");
    if (++attempts === 1) return;
    emit({ schemaVersion: 1, requestId, operation, state: "completed", terminal: true, ok: true, capabilities: { install: true, open: true } });
  });
  const result = await createPosConsoleClient(host, 2500)("capabilities");
  assert.equal(result.capabilities.install, true);
  assert.equal(host.calls.length, 2);
  assert.equal(host.calls[0].split(":")[2], host.calls[1].split(":")[2]);
  assert.equal(host.calls.some(line => line.endsWith(":status")), false);
  assert.equal(host.listenerCount(), 0);
});

test("a completed response for another operation cannot acknowledge this command", async () => {
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    emit({ schemaVersion: 1, requestId, operation: operation === "install" ? "open" : "install", state: "completed", terminal: true, ok: true });
  });
  const result = await createPosConsoleClient(host, 2000)("install", "/PandaDev/" + "a".repeat(64) + ".pap");
  assert.equal(result.operation, "install");
  assert.equal(host.calls.length, 2);
  assert.match(host.calls[1], /:status$/);
});

test("lost queued acknowledgement polls status without replaying the install command", async () => {
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    if (operation === "install") return;
    emit({schemaVersion:1,requestId,operation:"install",state:"completed",terminal:true,ok:true,appId:"ai.pandacat.app.test",version:"1.0.0"});
  });
  const result = await createPosConsoleClient(host, 2200)("install", "/PandaDev/" + "a".repeat(64) + ".pap");
  assert.equal(result.state,"completed");
  assert.equal(host.calls.filter((line)=>line.includes(":install:")).length,1);
  assert.match(host.calls[1],/:status$/);
});

test("explicit worker refusals back off with new IDs while an admitted install keeps its ID", async () => {
  const refusals = ["worker_busy", "busy"];
  const admitted = new Set();
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    if (operation === "install") {
      const error = refusals.shift();
      if (error) emit({schemaVersion:1,requestId,operation,state:"failed",terminal:true,ok:false,error});
      else { admitted.add(requestId); emit({schemaVersion:1,requestId,operation,state:"queued",terminal:false,ok:true}); }
    } else {
      assert.ok(admitted.has(requestId));
      emit({schemaVersion:1,requestId,operation:"install",state:"completed",terminal:true,ok:true,appId:"ai.pandacat.app.test",version:"1.0.0"});
    }
  });
  const result = await createPosConsoleClient(host, 2000)("install", "/PandaDev/" + "a".repeat(64) + ".pap");
  const attempts = host.calls.filter((line)=>line.includes(":install:"));
  assert.equal(result.state,"completed");
  assert.equal(attempts.length,3);
  assert.equal(new Set(attempts.map((line)=>line.split(":")[2])).size,3);
  assert.equal(admitted.size,1);
  assert.equal(host.calls.at(-1).split(":")[2],[...admitted][0]);
  assert.equal(host.listenerCount(),0);
});

test("persistent worker contention stays within the original operation deadline", async () => {
  const host = consoleHost(async (line, emit) => {
    const [, , requestId,operation] = line.split(":");
    emit({schemaVersion:1,requestId,operation,state:"failed",terminal:true,ok:false,error:"worker_busy"});
  });
  const started = Date.now();
  await assert.rejects(createPosConsoleClient(host, 120)("install", "/PandaDev/" + "a".repeat(64) + ".pap"), /install_timeout: worker_busy/);
  assert.ok(Date.now()-started<350);
  assert.equal(host.calls.length,1);
  assert.equal(host.listenerCount(),0);
});

test("late status-not-found responses cannot overwrite a matching terminal capability result", async () => {
  const host = consoleHost(async (line, emit) => {
    const [, , requestId,operation] = line.split(":");
    emit({schemaVersion:1,requestId,operation,state:"completed",terminal:true,ok:true,capabilities:{install:true,open:true}});
    emit({schemaVersion:1,requestId,operation:"status",state:"failed",terminal:true,ok:false,error:"request_not_found"});
  });
  const result = await createPosConsoleClient(host, 100)("capabilities");
  assert.equal(result.operation,"capabilities");
  assert.deepEqual(result.capabilities,{install:true,open:true});
  assert.equal(host.calls.length,1);
});

test("guest verifier failure propagates unchanged and unsubscribes", async () => {
  const host = consoleHost(async (line, emit) => {
    const requestId = line.split(":")[2];
    emit({ schemaVersion:1, requestId, operation:"install", state:"failed", terminal:true, ok:false, error:"package_v2_device_verifier_unavailable" });
  });
  await assert.rejects(createPosConsoleClient(host, 100)("install", "/PandaDev/" + "a".repeat(64) + ".pap"), /package_v2_device_verifier_unavailable/);
  assert.equal(host.listenerCount(), 0);
});

test("Runtime health updates require exact open request and package identity, including buffered early failure", async () => {
  let emit;
  const updates = [];
  const host = {async subscribeSerialLog(callback){emit=callback;return()=>{emit=undefined;};}};
  const monitor = await createPosRuntimeHealthMonitor(host,(result)=>updates.push(result));
  const expected={requestId:"opened_1",appId:"ai.pandacat.app.test",version:"1.0.0",packageDigest:"sha256:"+"a".repeat(64)};
  const send=(overrides={})=>{const value={schemaVersion:1,operation:"runtime",state:"failed",ok:false,terminal:true,error:"runtime_deadline_exceeded",...expected,...overrides};emit(`POS_APP:${value.requestId}:${JSON.stringify(value)}\n`);};
  send();
  assert.equal(updates.length,0);
  monitor.watch(expected);
  assert.equal(updates.length,1);
  assert.equal(updates[0].error,"runtime_deadline_exceeded");
  send({requestId:"stale_open"});
  send({packageDigest:"sha256:"+"b".repeat(64)});
  send({appId:"other.app"});
  assert.equal(updates.length,1);
  send({state:"running",ok:true,terminal:false,error:""});
  send({state:"stopped",ok:true,terminal:true,error:""});
  assert.equal(updates.length,1);
  assert.equal(updates[0].state,"failed");
  monitor.dispose();
  assert.equal(emit,undefined);
});

test("Runtime health resynchronizes fragmented messages after an interrupted POS_APP prefix", async () => {
  let emit;
  const updates = [];
  const monitor = await createPosRuntimeHealthMonitor({ async subscribeSerialLog(callback) {
    emit = callback; return () => { emit = undefined; };
  } }, result => updates.push(result));
  const expected = { requestId: "pos_mw0vbvu3_3", appId: "app.studio.watertracker.146671f5e109",
    version: "1.0.0", packageDigest: "sha256:" + "a".repeat(64) };
  const running = { schemaVersion: 1, ...expected, operation: "runtime", state: "running", ok: true, terminal: false };
  // 真实客户机日志曾出现此残缺前缀；完整消息仍必须按自身 requestId 和包身份校验。
  const line = `POS_APP:pos_mPOS_APP:${expected.requestId}:${JSON.stringify(running)}\n`;
  emit(line.slice(0, 13)); emit(line.slice(13, 71)); emit(line.slice(71));
  assert.equal(updates.length, 0);
  monitor.watch(expected);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].state, "running");
  emit(`POS_APP:${expected.requestId}:${JSON.stringify({ ...running, requestId: "other_request" })}\n`);
  assert.equal(updates.length, 1);
  emit(`POS_APP:${expected.requestId}:${JSON.stringify({ ...running, state: "failed", ok: false, terminal: true, error: "contains POS_APP:noise" })}\n`);
  assert.equal(updates.length, 2);
  assert.equal(updates[1].error, "contains POS_APP:noise");
  monitor.dispose();
});

test("session cancellation releases an outstanding firmware response listener", async () => {
  const host = consoleHost(async () => {});
  const controller = new AbortController();
  const pending = createPosConsoleClient(host, 180000, controller.signal)("capabilities");
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, /pos_runtime_cancelled/);
  assert.equal(host.listenerCount(), 0);
});

test("browser validates archive digest before stopping the previous guest", async () => {
  let stopped = false;
  const build = { schemaVersion:1, revision:1, appId:"ai.pandacat.app.test", version:"1.0.0", board:"mofei", packageDigest:"sha256:" + "0".repeat(64), packageUrl:"/__pos/package/1.pap" };
  assert.equal(isPosDevBuild(build), true);
  assert.equal(isPosDevBuild({...build, packageUrl:"https://other.invalid/package.pap"}), false);
  await assert.rejects(applyPosDevBuild(build, { async stopSim() { stopped = true; } }, async () => new Response("signed archive")), /digest_mismatch/);
  assert.equal(stopped, false);
});

test("browser stages exact package bytes, then requires real capability/install/open identities", async () => {
  const bytes = new TextEncoder().encode("signed exact artifact");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const steps = [];
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    steps.push(operation);
    emit({ schemaVersion:1, requestId, operation, state:"completed", terminal:true, ok:true,
      capabilities:{install:true,open:true}, appId:"ai.pandacat.app.test", version:"1.0.0", packageDigest:"sha256:"+digest });
    if (operation === "open") emit({ schemaVersion:1, requestId, operation:"runtime", state:"running", ok:true, terminal:false, appId:"ai.pandacat.app.test", version:"1.0.0", packageDigest:"sha256:"+digest });
  });
  Object.assign(host, {
    async chooseFirmware(board) { assert.equal(board,"mofei"); return "firmware.bin"; },
    async stopSim() { steps.push("stop"); return "stopped"; },
    async stageStudioPackage(board,path,actual) { assert.equal(board,"mofei"); assert.equal(path,`/PandaDev/${digest}.pap`); assert.deepEqual(actual,bytes); steps.push("stage"); },
    async startSim(board,firmware,location) { assert.equal(board,"mofei"); assert.equal(firmware,"firmware.bin"); assert.equal(location.name,"London"); steps.push("start"); return "started"; },
  });
  await applyPosDevBuild({ schemaVersion:1,revision:1,appId:"ai.pandacat.app.test",version:"1.0.0",board:"mofei",packageDigest:"sha256:"+digest,packageUrl:"/__pos/package/1.pap" }, host, async () => new Response(bytes));
  assert.deepEqual(steps,["stop","stage","start","capabilities","install","open"]);
});

for (const failure of ["stage", "open"]) test(`failed ${failure} restores prior exact package through real install/open protocol`, async () => {
  const original = new TextEncoder().encode("previous signed archive"), changed = new TextEncoder().encode("new signed archive");
  const info = (bytes,revision) => ({schemaVersion:1,revision,appId:"ai.pandacat.app.test",version:"1.0.0",board:"mofei",packageDigest:"sha256:"+createHash("sha256").update(bytes).digest("hex"),packageUrl:`/__pos/package/${revision}.pap`});
  let staged = 0, opened = 0, running = false;
  const written = [], installs = [];
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation,...args] = line.split(":");
    if (operation === "install") installs.push(args.join(":"));
    if (operation === "open" && ++opened === 2 && failure === "open") {
      emit({schemaVersion:1,requestId,operation,state:"failed",terminal:true,ok:false,error:"launch_failed"}); return;
    }
    emit({schemaVersion:1,requestId,operation,state:"completed",terminal:true,ok:true,capabilities:{install:true,open:true},appId:"ai.pandacat.app.test",version:"1.0.0",packageDigest:written.length ? info(written.at(-1).bytes,1).packageDigest : undefined});
    if (operation === "open") emit({schemaVersion:1,requestId,operation:"runtime",state:"running",ok:true,terminal:false,appId:"ai.pandacat.app.test",version:"1.0.0",packageDigest:info(written.at(-1).bytes,1).packageDigest});
  });
  Object.assign(host,{
    async chooseFirmware() {return "firmware.bin";},
    async stopSim() {running=false;return "stopped";},
    async stageStudioPackage(_board,path,bytes) { if (++staged===2 && failure==="stage") throw new Error("disk_full"); written.push({path,bytes:Uint8Array.from(bytes)}); },
    async startSim() {running=true;return "started";},
  });
  const previous = await applyPosDevBuild(info(original,1),host,async()=>new Response(original));
  await assert.rejects(applyPosDevBuild(info(changed,2),host,async()=>new Response(changed),undefined,previous),failure==="stage"?/disk_full/:/launch_failed/);
  assert.equal(running,true);
  assert.deepEqual(written.at(-1).bytes,original);
  assert.equal(installs.at(-1),`/PandaDev/${info(original,1).packageDigest.slice(7)}.pap`);
  assert.equal(host.calls.at(-1).split(":")[3],"open");
});

const workerSource = readFileSync(new URL("src/browserSimulatorRuntimeWorker.js", root), "utf8").replace(/^import[^\n]+\n/gm, "");
const serial = runInNewContext(workerSource + "\n;({sendSerialLine,setRunning(value){running=value;},read(){return qemuPty.read(1024);}})", {
  Uint8Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, Date, console,
  postMessage() {}, addEventListener() {},
});

test("actual worker serial transport forwards one bounded line into the real PTY queue", () => {
  assert.equal(serial.sendSerialLine("ping"),"browser_serial_runtime_not_running");
  serial.setRunning(true);
  assert.equal(serial.sendSerialLine("ping\nother"),"browser_serial_line_invalid");
  assert.equal(serial.sendSerialLine("x".repeat(513)),"browser_serial_line_invalid");
  assert.equal(serial.sendSerialLine("CMD:POS_APP:test:capabilities"),undefined);
  assert.equal(new TextDecoder().decode(Uint8Array.from(serial.read())),"CMD:POS_APP:test:capabilities\n");
});

test("terminal command success requires explicit boolean terminal, completed state, and true ok", async (t) => {
  for (const invalid of [
    { terminal: undefined }, { terminal: false }, { terminal: "true" },
    { state: "queued" }, { state: "running" }, { state: "failed" },
  ]) await t.test(JSON.stringify(invalid), async () => {
    const host = consoleHost(async (line, emit) => {
      const [, , requestId, operation] = line.split(":");
      emit({ schemaVersion: 1, requestId, operation, state: "completed", terminal: true, ok: true, ...invalid });
    });
    await assert.rejects(createPosConsoleClient(host, 35)("install", "/PandaDev/test.pap"), /install_timeout/);
    assert.equal(host.listenerCount(), 0);
  });
});

test("Runtime Running rejects missing or contradictory schema, ok, and terminal fields", async (t) => {
  for (const invalid of [
    { terminal: undefined }, { terminal: true }, { terminal: "false" },
    { ok: false }, { ok: "true" }, { schemaVersion: 2 },
  ]) await t.test(JSON.stringify(invalid), async () => {
    let emit;
    const updates = [];
    const monitor = await createPosRuntimeHealthMonitor({
      async subscribeSerialLog(callback) { emit = callback; return () => { emit = undefined; }; },
    }, result => updates.push(result));
    const identity = { requestId: "runtime_validation", appId: "app.example.test", version: "1.0.0", packageDigest: "sha256:" + "a".repeat(64) };
    monitor.watch(identity);
    const event = { schemaVersion: 1, ...identity, operation: "runtime", state: "running", ok: true, terminal: false, ...invalid };
    emit(`POS_APP:${identity.requestId}:${JSON.stringify(event)}\n`);
    assert.equal(updates.length, 0);
    monitor.dispose();
  });
});

test("a terminal Runtime owner cannot be revived by a later Running event", async () => {
  let emit;
  const updates = [];
  const monitor = await createPosRuntimeHealthMonitor({
    async subscribeSerialLog(callback) { emit = callback; return () => {}; },
  }, result => updates.push(result));
  const identity = { requestId: "terminal_owner", appId: "app.example.test", version: "1.0.0", packageDigest: "sha256:" + "a".repeat(64) };
  monitor.watch(identity);
  for (const value of [
    { state: "failed", ok: false, terminal: true, error: "callback_failed" },
    { state: "running", ok: true, terminal: false },
  ]) emit(`POS_APP:${identity.requestId}:${JSON.stringify({ schemaVersion: 1, operation: "runtime", ...identity, ...value })}\n`);
  assert.deepEqual(updates.map(result => result.state), ["failed"]);
  monitor.dispose();
});

test("shared package activation remains pending after open ACK until correlated Runtime Running", async () => {
  const bytes = new TextEncoder().encode("startup barrier archive");
  const build = { schemaVersion: 1, revision: 1, appId: "app.example.test", version: "1.0.0", board: "mofei", packageDigest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), packageUrl: "/__pos/package/1.pap" };
  let openObserved;
  const opened = new Promise(resolve => { openObserved = resolve; });
  const controller = new AbortController();
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    emit({ schemaVersion: 1, requestId, operation, state: "completed", terminal: true, ok: true, appId: build.appId, version: build.version, packageDigest: build.packageDigest, capabilities: { install: true, open: true } });
    if (operation === "open") openObserved();
  });
  Object.assign(host, {
    async chooseFirmware() { return "firmware.bin"; },
    async stopSim() { return "stopped"; },
    async stageStudioPackage() {},
    async startSim() { return "started"; },
  });
  let settled = false;
  const pending = applyPosDevBuild(build, host, async () => new Response(bytes), controller.signal);
  void pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await opened;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
  } finally {
    controller.abort();
    await pending.catch(() => {});
  }
  assert.equal(host.listenerCount(), 0);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function packageFixture(options = {}) {
  const bytes = new TextEncoder().encode("correlated startup package");
  const build = { schemaVersion: 1, revision: 1, appId: "app.example.runtime", version: "1.0.0", board: "mofei", packageDigest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), packageUrl: "/__pos/package/1.pap" };
  const opened = deferred(), errors = new Set(), steps = [];
  let emitSerial, openRequestId;
  const runtime = (overrides = {}) => emitSerial({ schemaVersion: 1, requestId: openRequestId, operation: "runtime", state: "running", ok: true, terminal: false, appId: build.appId, version: build.version, packageDigest: build.packageDigest, ...overrides });
  const host = consoleHost(async (line, emit) => {
    emitSerial = emit;
    const [, , requestId, operation] = line.split(":");
    if (operation === "open") { openRequestId = requestId; opened.resolve(requestId); }
    const reply = (overrides = {}) => emit({ schemaVersion: 1, requestId, operation, state: "completed", ok: true, terminal: true, appId: build.appId, version: build.version, packageDigest: build.packageDigest, capabilities: { install: true, open: true }, ...overrides });
    if (options.respond) await options.respond({ operation, requestId, reply, runtime, emit });
    else {
      reply();
      if (operation === "open" && options.autoRunning !== false) runtime();
    }
  });
  Object.assign(host, {
    async subscribeSimulatorError(handler) { errors.add(handler); return () => errors.delete(handler); },
    async chooseFirmware() { return "firmware.bin"; },
    async stopSim() { steps.push("stop"); return "stopped"; },
    async stageStudioPackage(_board, _path, actual) { steps.push("write"); assert.deepEqual(actual, bytes); },
    async startSim() { steps.push("start"); return "started"; },
  });
  return { host, build, bytes, opened: opened.promise, runtime, steps, errors,
    apply: (signal, timeoutMs = 300) => applyPosDevBuild(build, host, async () => new Response(bytes), signal, undefined, timeoutMs) };
}

test("missing Runtime Running has a finite deadline and releases its startup subscription", async () => {
  const f = packageFixture({ autoRunning: false });
  await assert.rejects(f.apply(undefined, 35), /pos_runtime_running_timeout/);
  assert.equal(f.host.listenerCount(), 0);
});

test("early Runtime Running waits for the valid open ACK and cannot replace a missing ACK", async (t) => {
  await t.test("delayed ACK", async () => {
    const release = deferred();
    const f = packageFixture({ respond: async ({ operation, reply, runtime }) => {
      if (operation === "open") { runtime(); await release.promise; }
      reply();
    } });
    let settled = false;
    const pending = f.apply().then(result => { settled = true; return result; });
    await f.opened;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    release.resolve();
    const prepared = await pending;
    assert.equal(prepared.openRequestId, await f.opened);
    assert.equal(f.host.listenerCount(), 0);
  });
  await t.test("missing ACK", async () => {
    const f = packageFixture({ respond: ({ operation, reply, runtime }) => {
      if (operation === "open") runtime();
      else if (operation !== "status") reply();
    } });
    await assert.rejects(f.apply(undefined, 35), /pos_runtime_open_timeout/);
    assert.equal(f.host.listenerCount(), 0);
  });
});

test("early Runtime Running cannot override a mismatched terminal open identity", async () => {
  const f = packageFixture({ respond: ({ operation, reply, runtime }) => {
    if (operation === "open") { runtime(); reply({ packageDigest: "sha256:" + "0".repeat(64) }); }
    else reply();
  } });
  await assert.rejects(f.apply(), /pos_opened_identity_mismatch/);
  assert.equal(f.host.listenerCount(), 0);
});

test("Runtime startup ignores every unrelated identity and malformed event before the real owner", async () => {
  const f = packageFixture({ autoRunning: false });
  let settled = false;
  const pending = f.apply().then(result => { settled = true; return result; });
  const requestId = await f.opened;
  for (const invalid of [
    { requestId: "stale_open" }, { appId: "app.example.other" }, { version: "2.0.0" },
    { packageDigest: "sha256:" + "0".repeat(64) }, { schemaVersion: 2 }, { operation: "open" },
    { terminal: undefined }, { terminal: true }, { ok: false },
    { state: "failed", ok: false, terminal: false, error: "invalid_failure" },
    { state: "stopped", ok: true, terminal: false },
  ]) f.runtime(invalid);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  f.runtime();
  assert.equal((await pending).openRequestId, requestId);
  assert.equal(f.host.listenerCount(), 0);
});

test("buffered events with the same request ID and different identity cannot replace the real owner", async () => {
  const f = packageFixture({ respond: ({ operation, reply, runtime }) => {
    if (operation === "open") {
      runtime();
      runtime({ appId: "app.example.other", state: "failed", ok: false, terminal: true, error: "unrelated_failure" });
    }
    reply();
  } });
  assert.equal((await f.apply()).openRequestId, await f.opened);
  assert.equal(f.host.listenerCount(), 0);
});

test("matching Runtime failure or stop rejects startup both before and after the open ACK", async (t) => {
  for (const early of [true, false]) for (const state of ["failed", "stopped"]) await t.test(`${state} ${early ? "before" : "after"} ACK`, async () => {
    const event = { state, ok: state === "stopped", terminal: true, ...(state === "failed" ? { error: "src/main.lua:17: callback failure" } : {}) };
    const f = packageFixture({ respond: ({ operation, reply, runtime }) => {
      if (early && operation === "open") runtime(event);
      reply();
    } });
    const pending = f.apply();
    const rejected = assert.rejects(pending, state === "failed" ? /main.lua:17: callback failure/ : /pos_runtime_stopped/);
    if (!early) { await f.opened; f.runtime(event); }
    await rejected;
    assert.equal(f.host.listenerCount(), 0);
  });
});

test("cancelling the Runtime startup wait releases all temporary subscriptions", async () => {
  const f = packageFixture({ autoRunning: false }), controller = new AbortController();
  const pending = f.apply(controller.signal);
  const rejected = assert.rejects(pending, /pos_runtime_cancelled/);
  await f.opened;
  controller.abort();
  await rejected;
  f.runtime();
  assert.equal(f.host.listenerCount(), 0);
});

test("disposing a Runtime monitor cancels its pending startup wait exactly once", async () => {
  let released = 0;
  const monitor = await createPosRuntimeHealthMonitor({ async subscribeSerialLog() { return () => { released++; }; } }, () => {});
  const pending = monitor.waitForRunning({ requestId: "pending", appId: "app.example.runtime", version: "1.0.0", packageDigest: "sha256:" + "a".repeat(64) }, 300);
  const rejected = assert.rejects(pending, /pos_runtime_cancelled/);
  monitor.dispose(); monitor.dispose();
  await rejected;
  assert.equal(released, 1);
});

test("fresh console clients cannot reuse a previous request ID in the same clock tick", async () => {
  const originalNow = Date.now;
  const host = consoleHost(async (line, emit) => {
    const [, , requestId, operation] = line.split(":");
    emit({ schemaVersion: 1, requestId, operation, state: "completed", terminal: true, ok: true });
  });
  try {
    Date.now = () => 1700000000000;
    await createPosConsoleClient(host, 100)("capabilities");
    await createPosConsoleClient(host, 100)("capabilities");
  } finally { Date.now = originalNow; }
  assert.notEqual(host.calls[0].split(":")[2], host.calls[1].split(":")[2]);
});

test("truthy nonboolean capability claims do not admit install or open", async () => {
  const f = packageFixture({ respond: ({ reply }) => reply({ capabilities: { install: "true", open: 1 } }) });
  await assert.rejects(f.apply(), /pos_runtime_admission_unavailable/);
  assert.equal(f.host.calls.length, 1);
  assert.equal(f.host.listenerCount(), 0);
});

function bridgeFixture(f) {
  const states = [], reports = [], stateWaiters = [];
  let events;
  class Events {
    handlers = new Map();
    closed = false;
    constructor() { events = this; }
    addEventListener(name, handler) { this.handlers.set(name, handler); }
    close() { this.closed = true; }
    emit(name, value) { this.handlers.get(name)?.({ data: JSON.stringify(value) }); }
  }
  const exports = {};
  const code = ts.transpileModule(`function createSimulatedLocation() { return {name:"London"}; }\n${source}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  runInNewContext(code, {
    exports, crypto: webcrypto, Uint8Array, AbortController, Error, URL, Map, Set, Promise, Date, setTimeout, clearTimeout, console,
    location: { href: "http://127.0.0.1:4173/?posDev=1" }, EventSource: Events,
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    dispatchEvent(event) {
      const state = JSON.parse(JSON.stringify(event.detail));
      states.push(state);
      for (const waiter of [...stateWaiters]) if (waiter.predicate(state)) {
        stateWaiters.splice(stateWaiters.indexOf(waiter), 1); waiter.resolve(state);
      }
    },
    async fetch(path, options) {
      if (path === "/__pos/state") return new Response(JSON.stringify(f.build));
      if (path === f.build.packageUrl) return new Response(f.bytes);
      if (path === "/__pos/runtime") { reports.push(JSON.parse(options.body)); return new Response("ok"); }
      throw new Error("unexpected_fixture_request");
    },
  });
  return { states, reports, start: timeoutMs => exports.startPosDevBridge(f.host, timeoutMs), events: () => events,
    state(predicate) {
      const existing = states.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise(resolve => stateWaiters.push({ predicate, resolve }));
    } };
}

test("pos dev never reports Running from an open ACK and exposes the missing-Running deadline", async () => {
  const f = packageFixture({ autoRunning: false }), bridge = bridgeFixture(f);
  const dispose = await bridge.start(35);
  try {
    await bridge.state(state => state.error === "pos_runtime_running_timeout");
    assert.equal(bridge.states.some(state => state.running), false);
    assert.equal(bridge.reports.some(report => report.status === "running"), false);
  } finally { await dispose(); }
  assert.equal(f.host.listenerCount(), 0);
  assert.equal(f.errors.size, 0);
  assert.equal(bridge.events().closed, true);
});

test("pos dev keeps exact-owner terminal failure visible after successful Running", async () => {
  const f = packageFixture(), bridge = bridgeFixture(f);
  const dispose = await bridge.start(300);
  try {
    await bridge.state(state => state.running);
    f.runtime({ state: "failed", ok: false, terminal: true, error: "late_callback_failure" });
    await bridge.state(state => state.error === "late_callback_failure");
    f.runtime();
    assert.equal(bridge.states.at(-1).running, false);
    assert.equal(bridge.states.at(-1).error, "late_callback_failure");
    assert.equal(bridge.reports.at(-1).status, "error");
  } finally { await dispose(); }
});

test("pos dev shutdown waits for an in-flight start and never launches its queued rebuild", async () => {
  const entered = deferred(), release = deferred();
  const f = packageFixture(), bridge = bridgeFixture(f);
  let running = false;
  f.host.startSim = async () => { entered.resolve(); await release.promise; running = true; return "started"; };
  f.host.stopSim = async () => { f.steps.push("stop"); running = false; return "stopped"; };
  const dispose = await bridge.start(300);
  await entered.promise;
  bridge.events().emit("build", { ...f.build, revision: 2, packageUrl: "/__pos/package/2.pap" });
  let stopped = false;
  const stopping = dispose().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(f.steps.filter(step => step === "stop").length, 1);
  release.resolve();
  await stopping;
  assert.equal(running, false);
  assert.equal(f.steps.filter(step => step === "stop").length, 2);
  assert.equal(f.steps.filter(step => step === "write").length, 1);
  assert.equal(f.host.calls.length, 0);
  assert.equal(f.host.listenerCount(), 0);
  assert.equal(f.errors.size, 0);
  assert.equal(dispose(), dispose());
});

test("pos dev shutdown surfaces a durable stop failure instead of reporting successful cleanup", async () => {
  const f = packageFixture(), bridge = bridgeFixture(f);
  const dispose = await bridge.start(300);
  await bridge.state(state => state.running);
  f.host.stopSim = async () => { throw new Error("browser_sd_persistence_failed"); };
  await assert.rejects(dispose(), /browser_sd_persistence_failed/);
  assert.equal(bridge.states.at(-1).running, false);
  assert.equal(bridge.states.at(-1).error, "browser_sd_persistence_failed");
  assert.equal(f.host.listenerCount(), 0);
  assert.equal(f.errors.size, 0);
});

test("pos dev publishes Stopped only after durable shutdown completion", async () => {
  const f = packageFixture(), bridge = bridgeFixture(f), release = deferred();
  const dispose = await bridge.start(300);
  await bridge.state(state => state.running);
  f.host.stopSim = async () => { await release.promise; return "stopped"; };
  const stopping = dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridge.states.at(-1).running, true);
  release.resolve();
  await stopping;
  assert.equal(bridge.states.at(-1).running, false);
  assert.match(bridge.states.at(-1).message, /Runtime stopped/);
});

test("unrelated Runtime noise cannot evict a watched terminal owner", async () => {
  let emit;
  const updates = [];
  const monitor = await createPosRuntimeHealthMonitor({ async subscribeSerialLog(callback) { emit = callback; return () => {}; } }, result => updates.push(result));
  const identity = { requestId: "pinned_owner", appId: "app.example.test", version: "1.0.0", packageDigest: "sha256:" + "a".repeat(64) };
  const send = overrides => { const event = { schemaVersion: 1, operation: "runtime", state: "running", ok: true, terminal: false, ...identity, ...overrides }; emit(`POS_APP:${event.requestId}:${JSON.stringify(event)}\n`); };
  monitor.watch(identity);
  send({ state: "failed", ok: false, terminal: true, error: "pinned_failure" });
  for (let index = 0; index < 20; index++) send({ requestId: `unrelated_${index}` });
  send({});
  assert.deepEqual(updates.map(result => result.state), ["failed"]);
  monitor.dispose();
});

test("Runtime noise before open ACK cannot discard an early terminal result", async () => {
  const f = packageFixture({ respond: ({ operation, reply, runtime }) => {
    if (operation === "open") {
      runtime({ state: "failed", ok: false, terminal: true, error: "early_pinned_failure" });
      for (let index = 0; index < 20; index++) runtime({ requestId: `unrelated_${index}` });
      runtime();
    }
    reply();
  } });
  await assert.rejects(f.apply(), /early_pinned_failure/);
  assert.equal(f.host.listenerCount(), 0);
});

test("pos dev retains qualified Running under unrelated early Runtime noise", async () => {
  const f = packageFixture({ respond: ({ operation, reply, runtime }) => {
    if (operation === "open") {
      runtime();
      for (let index = 0; index < 20; index++) runtime({ requestId: `unrelated_${index}` });
    }
    reply();
  } }), bridge = bridgeFixture(f);
  const dispose = await bridge.start(100);
  try {
    await f.opened;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.states.at(-1).running, true);
  } finally { await dispose(); }
});

test("actual completed unavailable capabilities refuse promptly with the firmware error", async () => {
  const host = consoleHost(async (line, emit) => {
    const requestId = line.split(":")[2];
    emit({ schemaVersion: 1, requestId, operation: "capabilities", state: "completed", ok: false, terminal: true, error: "package_v2_device_verifier_unavailable", appId: "", version: "", deviceId: "", capabilities: { install: false, open: false, transfer: false } });
  });
  await assert.rejects(createPosConsoleClient(host, 35)("capabilities"), /package_v2_device_verifier_unavailable/);
  assert.equal(host.calls.length, 1);
  assert.equal(host.listenerCount(), 0);
});

test("matching terminal request rejection fails promptly without accepting another operation", async () => {
  const host = consoleHost(async (line, emit) => {
    const requestId = line.split(":")[2];
    emit({ schemaVersion: 1, requestId, operation: "request", state: "failed", ok: false, terminal: true, error: "invalid_request" });
  });
  await assert.rejects(createPosConsoleClient(host, 35)("install", "/PandaDev/invalid.pap"), /invalid_request/);
  assert.equal(host.calls.length, 1);
  assert.equal(host.listenerCount(), 0);
});

test("actual unavailable capabilities never dispatch install or open in shared activation", async () => {
  const f = packageFixture({ respond: ({ reply }) => reply({ state: "completed", ok: false, terminal: true, error: "package_v2_device_verifier_unavailable", capabilities: { install: false, open: false, transfer: false } }) });
  await assert.rejects(f.apply(undefined, 35), /package_v2_device_verifier_unavailable/);
  assert.equal(f.host.calls.length, 1);
  assert.match(f.host.calls[0], /:capabilities$/);
  assert.equal(f.host.listenerCount(), 0);
});

test("progress extends the idle window but repeated status and the overall cap still end the wait", async () => {
  const queued = (requestId, extra) => ({ schemaVersion: 1, requestId, operation: "install", state: "running", ok: true, terminal: false, ...extra });
  let polls = 0;
  const moving = consoleHost(async (line, emit) => {
    const requestId = line.split(":")[2];
    if (++polls < 6) emit(queued(requestId, { progress: polls }));
    else emit({ ...queued(requestId), state: "completed", terminal: true });
  });
  assert.equal((await createPosConsoleClient(moving, 250)("install", "/PandaDev/test.pap")).state, "completed");
  assert.equal(polls, 6);
  const stuck = consoleHost(async (line, emit) => emit(queued(line.split(":")[2])));
  await assert.rejects(createPosConsoleClient(stuck, 250)("install", "/PandaDev/test.pap"), /install_timeout/);
});

test("the wait deadline ignores a suspended page and never exceeds its cap", () => {
  let now = 0;
  const deadline = createPosProgressDeadline(1000, () => now);
  now = 300_000;
  assert.equal(deadline.remaining(), 1000);
  now += 900;
  deadline.progress();
  now += 900;
  assert.equal(deadline.remaining(), 100);
  for (let step = 0; step < 10; step++) { deadline.progress(); now += 900; }
  assert.ok(deadline.remaining() <= 0);
});
