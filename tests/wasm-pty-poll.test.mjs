import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { assertWasmPtySource } from "../scripts/patch-wasm-continuations.mjs";
import { patchWasmPtySources } from "../scripts/patch-wasm-pty-source.mjs";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures/wasm-pty-source");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const emission = JSON.parse(readFileSync(join(fixture, "emission.json"), "utf8"));
const functions = new Map(), sources = new Map();
for (const mode of ["red", "green"]) {
  const source = readFileSync(join(fixture, `emitted-${mode}.js`), "utf8");
  assert.equal(sha(source), emission.emissions.find(entry => entry.mode === mode).jsSha256);
  sources.set(mode, source);
  const file = ts.createSourceFile("actual-emitted.js", source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS), nodes = new Map();
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name) nodes.set(node.name.text, node.getText(file));
    if (ts.isVariableDeclaration(node) && node.initializer) nodes.set(node.name.getText(file), node.initializer.getText(file));
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === "FS" && ts.isObjectLiteralExpression(node.initializer)) {
      for (const member of node.initializer.properties) {
        if (ts.isMethodDeclaration(member)) nodes.set(`FS_${member.name.getText(file)}`, `function${member.getText(file).slice(member.name.getText(file).length)}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);functions.set(mode, nodes);
}
const worker = ts.createSourceFile("actual-worker.js", readFileSync(new URL("../src/browserSimulatorRuntimeWorker.js", import.meta.url), "utf8"), ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
const workerFunctions = [];
ts.forEachChild(worker, node => { if (ts.isFunctionDeclaration(node) && ["createBrowserQemuPty", "subscribe"].includes(node.name?.text)) workerFunctions.push(node.getText(worker)); });
assert.equal(workerFunctions.length, 2);

function runtime(mode = "green") {
  const heap = new SharedArrayBuffer(1024), timers = [], calls = [], nodes = functions.get(mode);
  const state = { HEAP32: new Int32Array(heap), HEAPU32: new Uint32Array(heap), HEAP16: new Int16Array(heap), HEAPU8: new Uint8Array(heap),
    HEAP8: new Int8Array(heap), Uint8Array, TextDecoder, performance, ENVIRONMENT_IS_PTHREAD: false,
    PThread: { currentProxiedOperationCallerThread: 0 }, SYSCALLS: { DEFAULT_POLLMASK: 5 }, log() {}, assert: assert.ok,
    setTimeout: (...args) => { timers.push(args[1]);return setTimeout(...args); }, clearTimeout,
    FS: { ErrnoError: class extends Error { constructor(errno) { super();this.name = "ErrnoError";this.errno = errno; } } } };
  vm.createContext(state);vm.runInContext(workerFunctions.join("\n") + "\nglobalThis.PTY=createBrowserQemuPty();", state);
  let subscriptions = 0;
  for (const method of ["onReadable", "onSignal"]) {
    const original = state.PTY[method];
    state.PTY[method] = listener => { subscriptions++;const disposable = original(listener);return { dispose() { subscriptions--;disposable.dispose(); } }; };
  }
  for (const name of ["TTY", "PANDA_PTY_TIMEVAL_LAYOUT", "PTY_pollTimeout", "PTY_askToWaitAgain", "PTY_waitForReadableWithCallback", "PTY_wrapPoll", "___syscall_poll", "___syscall__newselect", "PTY_waitForReadableWithAtomicImpl", "PTY_waitForReadableWithAtomic", "PTY_handleSleepWithAtomic", "PTY_atomicIndex"]) {
    assert.ok(nodes.has(name), name);vm.runInContext(`globalThis.${name}=${nodes.get(name)};`, state);
  }
  if (nodes.has("PTY_selectTimeout")) vm.runInContext(`globalThis.PTY_selectTimeout=${nodes.get("PTY_selectTimeout")};`, state);
  if (nodes.has("PTY_clearSelectFds")) vm.runInContext(`globalThis.PTY_clearSelectFds=${nodes.get("PTY_clearSelectFds")};`, state);
  for (const name of ["PIPEFS", "doWritev", "_fd_write", "PTY_pollWake", "PTY_finishPoll"]) {
    if (nodes.has(name)) vm.runInContext(`globalThis.${name}=${nodes.get(name)};`, state);
  }
  if (nodes.has("xterm_pty_old_fd_write")) vm.runInContext(nodes.get("xterm_pty_old_fd_write"), state);
  for (const name of ["xterm_pty_old_poll", "xterm_pty_old_newselect"]) vm.runInContext(`globalThis.${name}=${nodes.get(name)};`, state);
  state.PTY_handleSleep = callback => { let value;callback(result => { value = result; });return value; };
  state.PTY_waitForReadable = state.PTY_waitForReadableWithCallback;
  const stream = { tty: {}, flags: 0, stream_ops: state.TTY.stream_ops };
  state.FS.getStream = fd => fd === 0 ? stream : fd === 7 ? { stream_ops: { poll: (_stream, timeout) => { calls.push(timeout);return 1; } } } : undefined;
  state.SYSCALLS.getStreamFromFD = fd => { const found = state.FS.getStream(fd);if (!found) throw new state.FS.ErrnoError(8);return found; };
  return { state, stream, timers, calls, subscriptionCount: () => subscriptions,
    poll(timeout, fds = [0]) { fds.forEach((fd, i) => { state.HEAP32[i * 2] = fd;state.HEAP16[i * 4 + 2] = 1; });return state.xterm_pty_old_poll(0, fds.length, timeout); },
    select(timeout, fds = [0], kind = "read") {
      for (const ptr of [16, 32, 48]) { state.HEAP32[ptr >> 2] = 0;state.HEAP32[(ptr + 4) >> 2] = 0; }
      const ptr = { read: 16, write: 32, except: 48 }[kind];
      for (const fd of fds) state.HEAP32[(ptr + (fd < 32 ? 0 : 4)) >> 2] |= 1 << (fd % 32);
      state.HEAPU8.fill(0, 64, 64 + state.PANDA_PTY_TIMEVAL_LAYOUT.size);
      if (timeout !== null) {
        state.HEAP32[(64 + state.PANDA_PTY_TIMEVAL_LAYOUT.sec) >> 2] = Math.floor(timeout / 1000);
        state.HEAP32[(64 + state.PANDA_PTY_TIMEVAL_LAYOUT.usec) >> 2] = (timeout % 1000) * 1000;
      }
      return state.xterm_pty_old_newselect(Math.max(...fds) + 1, kind === "read" ? ptr : 0, kind === "write" ? ptr : 0, kind === "except" ? ptr : 0, timeout === null ? 0 : 64);
    },
    wait(timeout) { return new Promise(resolve => state.PTY_waitForReadableWithCallback(resolve, timeout)); }, push(bytes) { state.PTY.pushInput(bytes); } };
}

function pipeRuntime() {
  const r = runtime(), streams = new Map(), original = r.state.FS.getStream, nodes = functions.get("green");
  r.state.FS.getStream = fd => streams.get(fd) ?? original(fd);
  r.state.FS.createNode = (_parent, name, mode) => ({ name, mode });
  r.state.FS.createStream = stream => {
    const fd = 7 + streams.size;
    const value = { ...stream, fd, position: 0 };streams.set(fd, value);return value;
  };
  for (const name of ["write", "isClosed", "isDir"]) {
    vm.runInContext(`FS.${name}=${nodes.get(`FS_${name}`)};`, r.state);
  }
  const pipe = r.state.PIPEFS.createPipe();
  return { ...r, pipe, streams,
    write(fd = pipe.writable_fd, bytes = [66]) {
      r.state.HEAPU8.set(bytes, 160);r.state.HEAPU32[32] = 160;r.state.HEAPU32[33] = bytes.length;
      r.state.HEAPU32[36] = 12345;
      return { errno: r.state._fd_write(fd, 128, 1, 144), count: r.state.HEAPU32[36] };
    },
  };
}

async function flushJobs() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

for (const wrapper of ["poll", "select"]) {
  test(`emitted ${wrapper} wakes from real PIPEFS fd_write before any fallback timer`, async () => {
    const r = pipeRuntime(), clock = controlledClock(r);let completed = false;
    r.state.PTY_handleSleep = start => new Promise(resolve => start(resolve));
    if (wrapper === "poll") r.poll(-1, [r.pipe.readable_fd]);else r.select(null, [r.pipe.readable_fd]);
    const pending = Promise.resolve(wrapper === "poll" ? r.state.___syscall_poll(0, 1, -1)
      : r.state.___syscall__newselect(8, 16, 0, 0, 0)).then(value => { completed = true;return value; });
    try {
      assert.equal(completed, false);assert.equal(clock.pending, 1);
      assert.deepEqual(r.write(), { errno: 0, count: 1 });await flushJobs();
      assert.equal(completed, true, "Successful PIPEFS writes must wake poll/select without advancing the fallback timer");
      assert.equal(await pending, 1);assert.equal(clock.now, 0);assert.equal(clock.pending, 0);assert.equal(r.subscriptionCount(), 0);
    } finally {
      await clock.advance(10);await pending;
    }
  });

  test(`emitted ${wrapper} latches a pipe write between its scan and wait registration`, async () => {
    const r = pipeRuntime(), clock = controlledClock(r), wait = r.state.PTY_waitForReadable;
    r.state.PTY_handleSleep = start => new Promise(resolve => start(resolve));
    if (wrapper === "poll") r.poll(-1, [7]);else r.select(null, [7]);
    let writes = 0;
    r.state.PTY_waitForReadable = (...args) => { writes++;assert.deepEqual(r.write(), { errno: 0, count: 1 });return wait(...args); };
    assert.equal(await (wrapper === "poll" ? r.state.___syscall_poll(0, 1, -1)
      : r.state.___syscall__newselect(8, 16, 0, 0, 0)), 1);
    assert.equal(writes, 1);assert.equal(clock.now, 0);assert.equal(clock.pending, 0);assert.equal(r.subscriptionCount(), 0);
    assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), []);
  });

  for (const outcome of ["timeout", "signal"]) {
    test(`emitted ${wrapper} cleans pipe registrations after ${outcome}`, async () => {
      const r = pipeRuntime(), clock = controlledClock(r);r.push([65]);
      r.state.PTY_handleSleep = start => new Promise(resolve => start(resolve));
      if (wrapper === "poll") r.poll(4, [7]);else r.select(4, [7]);
      const pending = wrapper === "poll" ? r.state.___syscall_poll(0, 1, 4)
        : r.state.___syscall__newselect(8, 16, 0, 0, 64);
      assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), ["0"]);
      if (outcome === "signal") r.state.PTY.signal("SIGINT");else await clock.advance(4);
      assert.equal(await pending, outcome === "signal" ? -27 : 0);
      assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), []);assert.equal(clock.pending, 0);assert.equal(r.subscriptionCount(), 0);
      assert.deepEqual(r.write(), { errno: 0, count: 1 });await flushJobs();
      assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), []);assert.deepEqual(Array.from(r.state.PTY.read(4)), [65]);
    });
  }
}

test("real fd_write preserves errors/counts and ignores unrelated, zero and nonpipe writes", async () => {
  const r = pipeRuntime(), clock = controlledClock(r), other = r.state.PIPEFS.createPipe();r.push([65]);
  const regular = r.state.FS.createStream({ node: { mode: 32768 }, flags: 1, stream_ops: { write: (_s, _b, _o, length) => length } });
  r.state.PTY_handleSleep = start => new Promise(resolve => start(resolve));r.poll(-1, [7]);
  let completed = false;
  const pending = r.state.___syscall_poll(0, 1, -1).then(value => { completed = true;return value; });
  const scan = r.state.PTY_pollWake.pending[0];
  for (const [fd, bytes, expected] of [[other.writable_fd, [9], { errno: 0, count: 1 }],
    [8, [], { errno: 0, count: 0 }], [99, [9], { errno: 8, count: 12345 }],
    [7, [9], { errno: 8, count: 12345 }], [regular.fd, [9, 10], { errno: 0, count: 2 }]]) {
    assert.deepEqual(r.write(fd, bytes), expected);await flushJobs();
    assert.equal(completed, false);assert.equal(scan.ready, false);assert.equal(r.state.PTY_pollWake.pending[0], scan);
    assert.equal(clock.pending, 1);assert.equal(r.subscriptionCount(), 2);
  }
  const write = r.state.FS.write, fatal = new Error("write failure");r.state.FS.write = () => { throw fatal; };
  assert.throws(() => r.write(), error => error === fatal);r.state.FS.write = write;
  assert.equal(completed, false);assert.equal(scan.ready, false);
  assert.deepEqual(r.write(8, [1, 2, 3]), { errno: 0, count: 3 });assert.equal(await pending, 1);
  assert.equal(clock.now, 0);assert.equal(clock.pending, 0);assert.deepEqual(Array.from(r.state.PTY.read(4)), [65]);
});

test("root and distinct proxied callers wake together only for their watched pipe", async () => {
  const r = pipeRuntime(), clock = controlledClock(r), other = r.state.PIPEFS.createPipe();
  for (const [caller, fd, index] of [[0, 7, 80], [11, 7, 81], [22, 7, 82], [33, other.readable_fd, 83]]) {
    r.state.PThread.currentProxiedOperationCallerThread = caller;
    assert.equal(r.poll(4, [fd]), -1006);r.state.HEAP32[index] = -1;
    r.state.PTY_waitForReadableWithAtomicImpl(index, 4, false);
  }
  r.state.PThread.currentProxiedOperationCallerThread = 0;
  assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), ["0", "11", "22", "33"]);
  r.write();await flushJobs();
  for (const index of [80, 81, 82]) assert.equal(r.state.HEAP32[index], 0);
  assert.equal(r.state.HEAP32[83], -1);assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), ["33"]);
  assert.equal(clock.now, 0);assert.equal(clock.pending, 1);assert.equal(r.subscriptionCount(), 2);
  await clock.advance(4);assert.equal(r.state.HEAP32[83], 2);
  assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), []);assert.equal(clock.pending, 0);assert.equal(r.subscriptionCount(), 0);
  assert.equal(r.select(4, [6]), -8);assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), []);
});

for (const wrapper of ["poll", "select"]) {
  for (const thrown of [null, undefined]) {
    test(`emitted ${wrapper} cleans a nullish ${String(thrown)} stream failure before SDK fatal handling`, () => {
      const r = runtime(), clock = controlledClock(r), original = r.state.FS.getStream, scan = r.state.PTY_pollWake.scan;
      let caught = false, observed;
      r.state.PThread.currentProxiedOperationCallerThread = 77;
      r.state.FS.getStream = fd => fd === 7 ? { stream_ops: { poll: () => {
        assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), ["77"]);throw thrown;
      } } } : original(fd);
      r.state.PTY_pollWake.scan = impl => {
        try { return scan(impl); }
        catch (error) { caught = true;observed = error;throw error; }
      };
      assert.throws(() => wrapper === "poll" ? r.poll(5, [7]) : r.select(5, [7]), error => error.name === "TypeError");
      assert.deepEqual(Object.keys(r.state.PTY_pollWake.pending), []);
      assert.equal(caught, true);assert.equal(observed, thrown);
      assert.equal(clock.pending, 0);assert.equal(r.subscriptionCount(), 0);
    });
  }
}

for (const wrapper of ["poll", "select"]) {
  for (const boundary of ["before", "after"]) {
    test(`real pthread ${wrapper} wakes on emitted fd_write ${boundary} atomic registration without timer progress`, async () => {
      const root = pipeRuntime(), clock = controlledClock(root), nodes = functions.get("green"), children = [], routes = [];
      root.push([65]);
      const names = ["PTY_atomicIndex", "PTY_waitForReadableWithAtomic", "PTY_waitForReadableWithAtomicImpl", "PTY_handleSleepWithAtomic", "PTY_wrapPoll",
        "PTY_finishPoll", "PTY_selectTimeout", "PTY_clearSelectFds", "___syscall_poll", "___syscall__newselect",
        "xterm_pty_old_poll", "xterm_pty_old_newselect", "_fd_write"];
      const code = names.map(name => `globalThis.${name}=${nodes.get(name)};`).join("\n");
      const table = nodes.get("proxiedFunctionTable").slice(1, -1).split(",").map(name => name.trim());
      let writer;
      function start(operation, caller) {
        const control = new Int32Array(new SharedArrayBuffer(8));
        const child = new Worker(`
          const {parentPort,workerData}=require('node:worker_threads'),vm=require('node:vm');
          const control=new Int32Array(workerData.control),heap=workerData.heap;
          const state={HEAP32:new Int32Array(heap),HEAPU32:new Uint32Array(heap),performance:{now:()=>0},
            ENVIRONMENT_IS_PTHREAD:true,_malloc:()=>256};
          state.proxyToMainThread=(index,sync,...args)=>{
            if(sync)Atomics.store(control,0,-1);
            parentPort.postMessage({type:'proxy',index,sync,args});
            if(sync){Atomics.wait(control,0,-1);return Atomics.load(control,1);}
          };
          vm.createContext(state);vm.runInContext(workerData.code,state);
          state.PTY_handleSleep=state.PTY_handleSleepWithAtomic;
          state.PTY_waitForReadable=state.PTY_waitForReadableWithAtomic;
          let result;
          if(workerData.operation==='write')result=state._fd_write(8,128,1,144);
          else if(workerData.wrapper==='poll'){
            state.HEAP32[0]=7;new Int16Array(heap)[2]=1;result=state.___syscall_poll(0,1,-1);
          }else{state.HEAP32[4]=1<<7;result=state.___syscall__newselect(8,16,0,0,0);}
          parentPort.postMessage({type:'result',result});parentPort.close();
        `, { eval: true, workerData: { code, heap: root.state.HEAP32.buffer, control: control.buffer, wrapper, operation } });
        children.push(child);
        return new Promise((resolve, reject) => {
          const watchdog = setTimeout(() => reject(new Error("pipe_atomic_proxy_test_timeout")), 1500);
          child.on("error", error => { clearTimeout(watchdog);reject(error); });
          child.on("message", message => {
            if (message.type === "result") { clearTimeout(watchdog);resolve(message.result);return; }
            try {
              const name = table[message.index];routes.push([caller, name, message.sync]);
              assert.equal(typeof root.state[name], "function", name);
              root.state.PThread.currentProxiedOperationCallerThread = caller;
              let result;
              try { result = root.state[name](...message.args); }
              finally { root.state.PThread.currentProxiedOperationCallerThread = 0; }
              if (caller === 77 && name === `xterm_pty_old_${wrapper === "poll" ? "poll" : "newselect"}` && result === -1006 && boundary === "before") {
                assert.deepEqual(root.write(), { errno: 0, count: 1 });
              }
              if (caller === 77 && name === "PTY_waitForReadableWithAtomicImpl") {
                assert.equal(message.sync, 0);assert.equal(message.args[2], false);
                if (boundary === "after") {
                  assert.equal(root.state.HEAP32[message.args[0]], -1);assert.equal(root.subscriptionCount(), 2);
                  root.state.HEAPU8[160] = 66;root.state.HEAPU32[32] = 160;root.state.HEAPU32[33] = 1;
                  writer = start("write", 99);
                }
              }
              if (message.sync) { Atomics.store(control, 1, result);Atomics.store(control, 0, 0);Atomics.notify(control, 0); }
            } catch (error) { clearTimeout(watchdog);reject(error); }
          });
        });
      }
      try {
        assert.equal(await start("wait", 77), 1);
        if (writer) { assert.equal(await writer, 0);assert.equal(root.state.HEAPU32[36], 1); }
        assert.ok(routes.some(([caller, name, sync]) => caller === 77 && name === "PTY_waitForReadableWithAtomicImpl" && sync === 0));
        if (boundary === "after") assert.ok(routes.some(([caller, name, sync]) => caller === 99 && name === "_fd_write" && sync === 1));
        assert.equal(clock.now, 0);assert.equal(clock.pending, 0);assert.equal(root.subscriptionCount(), 0);
        assert.deepEqual(Object.keys(root.state.PTY_pollWake.pending), []);assert.deepEqual(Array.from(root.state.PTY.read(4)), [65]);
      } finally {
        root.state.PTY.signal("SIGINT");await flushJobs();await Promise.all(children.map(child => child.terminate()));
      }
    });
  }
}

function controlledClock(r) {
  let now = 0, nextId = 0;
  const pending = new Map();
  r.state.performance = { now: () => now };
  r.state.setTimeout = (callback, delay, ...args) => {
    const id = ++nextId;
    pending.set(id, { at: now + delay, callback, args });
    return id;
  };
  r.state.clearTimeout = id => pending.delete(id);
  return {
    get now() { return now; },
    get pending() { return pending.size; },
    async advance(milliseconds) {
      now += milliseconds;
      for (const [id, timer] of [...pending]) {
        if (timer.at <= now) { pending.delete(id);timer.callback(...timer.args); }
      }
      await Promise.resolve();await Promise.resolve();await Promise.resolve();
    },
  };
}

for (const wrapper of ["poll", "select"]) {
  test(`complete emitted ${wrapper} wakes on late non-TTY readiness without UART input`, async () => {
    const r = runtime(), clock = controlledClock(r), original = r.state.FS.getStream;
    let ready = false, checksAfterReady = 0, completed = false, value;
    r.state.FS.getStream = fd => fd === 7 ? { stream_ops: { poll: () => {
      if (ready) checksAfterReady++;
      return ready ? 1 : 0;
    } } } : original(fd);
    r.state.PTY_handleSleep = start => new Promise(resolve => start(resolve));
    if (wrapper === "poll") r.poll(-1, [0, 7]);else r.select(null, [0, 7]);
    const pending = (wrapper === "poll" ? r.state.___syscall_poll(0, 2, -1)
      : r.state.___syscall__newselect(8, 16, 0, 0, 0)).then(result => { completed = true;value = result; });
    assert.equal(r.subscriptionCount(), 2);
    ready = true;
    await clock.advance(10);
    try {
      assert.equal(completed, true, "A descriptor becoming ready after registration must complete without unrelated TTY input");
      assert.equal(value, 1);assert.ok(checksAfterReady > 0);
      if (wrapper === "poll") assert.equal(r.state.HEAP16[6], 1);
      else assert.equal(r.state.HEAP32[4], 1 << 7);
      assert.equal(r.subscriptionCount(), 0);assert.equal(clock.pending, 0);assert.equal(r.state.PTY.readable, false);
    } finally {
      if (!completed) { r.push([65]);await pending; }
    }
  });

  test(`complete emitted ${wrapper} keeps one finite deadline across internal rescans`, async () => {
    const r = runtime(), clock = controlledClock(r), original = r.state.FS.getStream;
    r.state.FS.getStream = fd => fd === 7 ? { stream_ops: { poll: () => 0 } } : original(fd);
    r.state.PTY_handleSleep = start => new Promise(resolve => start(resolve));
    if (wrapper === "poll") r.poll(25, [0, 7]);else r.select(25, [0, 7]);
    let completed = false;
    const pending = (wrapper === "poll" ? r.state.___syscall_poll(0, 2, 25)
      : r.state.___syscall__newselect(8, 16, 0, 0, 64)).then(value => { completed = true;return value; });
    r.state.Date = { now: () => -1000000 };
    await clock.advance(10);assert.equal(completed, false);
    r.state.Date = { now: () => 1000000 };
    await clock.advance(10);assert.equal(completed, false);
    await clock.advance(5);assert.equal(completed, true);assert.equal(await pending, 0);
    assert.equal(clock.now, 25);assert.equal(clock.pending, 0);assert.equal(r.subscriptionCount(), 0);
    if (wrapper === "select") assert.equal(r.state.HEAP32[4], 0);
  });

  test(`complete emitted ${wrapper} iterates synchronous wait slices without growing the JS stack`, () => {
    const r = runtime(), original = r.state.FS.getStream;
    let now = 0, waits = 0;
    r.state.performance = { now: () => now };
    r.state.FS.getStream = fd => fd === 7 ? { stream_ops: { poll: () => waits >= 5000 ? 1 : 0 } } : original(fd);
    r.state.PTY_handleSleep = r.state.PTY_handleSleepWithAtomic;
    r.state.PTY_waitForReadable = (callback, timeout) => {
      assert.ok(timeout > 0 && timeout <= 10);
      waits++;now += timeout;callback(2);
    };
    if (wrapper === "poll") r.poll(-1, [0, 7]);else r.select(null, [0, 7]);
    const result = wrapper === "poll" ? r.state.___syscall_poll(0, 2, -1)
      : r.state.___syscall__newselect(8, 16, 0, 0, 0);
    assert.equal(result, 1);assert.equal(waits, 5000);assert.equal(r.subscriptionCount(), 0);
  });

  for (const queuedRootInput of [false, true]) {
  test(`complete emitted ${wrapper} rescans late readiness after a real cross-thread atomic wait ${queuedRootInput ? "with" : "without"} unrelated queued UART`, async () => {
    const root = runtime(), ready = new Int32Array(new SharedArrayBuffer(4)), nodes = functions.get("green");
    if (queuedRootInput) root.push([65]);
    const names = ["TTY", "PTY_pollTimeout", "PTY_askToWaitAgain", "PTY_waitForReadableWithAtomic", "PTY_handleSleepWithAtomic", "PTY_atomicIndex", "PTY_wrapPoll", "PTY_selectTimeout", "PTY_clearSelectFds", "PTY_pollWake", "PTY_finishPoll", "___syscall_poll", "___syscall__newselect"];
    const code = names.map(name => `globalThis.${name}=${nodes.get(name)};`).join("\n")
      + "\n" + ["xterm_pty_old_poll", "xterm_pty_old_newselect"].map(name => `globalThis.${name}=${nodes.get(name)};`).join("\n");
    const child = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const vm = require('node:vm');
      const heap = workerData.heap, ready = new Int32Array(workerData.ready);
      const state = { HEAP32: new Int32Array(heap), HEAPU32: new Uint32Array(heap), HEAP16: new Int16Array(heap),
        performance, ENVIRONMENT_IS_PTHREAD: false, PThread: { currentProxiedOperationCallerThread: 0 }, PTY: { readable: false }, SYSCALLS: { DEFAULT_POLLMASK: 5 },
        FS: { ErrnoError: class extends Error { constructor(errno) { super();this.name='ErrnoError';this.errno=errno; } } }, _malloc: () => 256 };
      vm.createContext(state);vm.runInContext(workerData.code,state);
      const tty = { tty: {}, stream_ops: state.TTY.stream_ops };
      state.FS.getStream = fd => fd === 0 ? tty : fd === 7 ? { stream_ops: { poll: () => Atomics.load(ready,0) ? 1 : 0 } } : undefined;
      state.SYSCALLS.getStreamFromFD = fd => state.FS.getStream(fd);
      state.PTY_handleSleep = state.PTY_handleSleepWithAtomic;
      state.PTY_waitForReadable = state.PTY_waitForReadableWithAtomic;
      state.PTY_waitForReadableWithAtomicImpl = (atomicIndex,timeout,allowQueuedInput) => parentPort.postMessage({type:'wait',atomicIndex,timeout,allowQueuedInput});
      if(workerData.wrapper==='poll') { state.HEAP32[0]=workerData.queuedRootInput?7:0;state.HEAP16[2]=1;if(!workerData.queuedRootInput){state.HEAP32[2]=7;state.HEAP16[6]=1;} }
      else state.HEAP32[4]=(workerData.queuedRootInput?0:1)|(1<<7);
      const result=workerData.wrapper==='poll' ? state.___syscall_poll(0,workerData.queuedRootInput?1:2,-1) : state.___syscall__newselect(8,16,0,0,0);
      parentPort.postMessage({type:'result',result,readfds:state.HEAP32[4],revents:state.HEAP16[workerData.queuedRootInput?3:7]});
      parentPort.close();
    `, { eval: true, workerData: { heap: root.state.HEAP32.buffer, ready: ready.buffer, code, wrapper, queuedRootInput } });
    let waitCount = 0;
    try {
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("atomic_poll_rescan_test_timeout")), 1000);
        child.on("error", error => { clearTimeout(timer);reject(error); });
        child.on("message", message => {
          if (message.type === "result") { clearTimeout(timer);resolve(message);return; }
          try {
            assert.equal(message.type, "wait");assert.ok(message.timeout > 0 && message.timeout <= 10);waitCount++;
            assert.equal(message.allowQueuedInput, false);
            root.state.PTY_waitForReadableWithAtomicImpl(message.atomicIndex, message.timeout, message.allowQueuedInput);
            assert.equal(root.subscriptionCount(), 2);
            Atomics.store(ready, 0, 1);
          } catch (error) { clearTimeout(timer);reject(error); }
        });
      });
      assert.equal(result.result, 1);assert.ok(waitCount > 0);
      assert.equal(wrapper === "poll" ? result.revents : result.readfds, wrapper === "poll" ? 1 : 1 << 7);
      assert.equal(root.subscriptionCount(), 0);assert.equal(root.state.PTY.readable, queuedRootInput);
      if (queuedRootInput) assert.deepEqual(Array.from(root.state.PTY.read(4)), [65]);
    } finally { await child.terminate(); }
  });
  }
}

test("actual source libraries and compiler emissions have pinned provenance", () => {
  assert.equal(emission.emscriptenVersion, "3.1.50");assert.equal(emission.xtermPtyVersion, "0.10.1");
  assert.equal(sha(readFileSync(new URL("../scripts/wasm-pty-source.patch", import.meta.url))), emission.sourcePatchSha256);
  for (const entry of emission.sourceLibraries) assert.equal(sha(readFileSync(join(fixture, entry.key === "pty" ? "emscripten-pty.js" : "library_syscall.js"))), entry.beforeSha256);
});

test("source patch is exact, idempotent, and rejects unreviewed source", () => {
  const dir = mkdtempSync(join(tmpdir(), "panda-pty-source-test-"));
  try {
    const ptySource = join(dir, "emscripten-pty.js"), syscallSource = join(dir, "library_syscall.js");
    copyFileSync(join(fixture, "emscripten-pty.js"), ptySource);copyFileSync(join(fixture, "library_syscall.js"), syscallSource);
    const options = { ptySource, syscallSource, outputDir: join(dir, "output") }, first = patchWasmPtySources(options);
    assert.deepEqual(patchWasmPtySources(options), first);
    for (const entry of first.files) assert.equal(entry.patchedSha256, emission.sourceLibraries.find(source => source.key === entry.key).afterSha256);
    assert.throws(() => patchWasmPtySources({ ...options, syscallSource: join(fixture, "probe.c") }), /source_version_mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("baseline blocks an empty nonblocking TTY; source-patched read returns EAGAIN", () => {
  const old = runtime("red"), fixed = runtime();old.stream.flags = fixed.stream.flags = 2048;
  assert.throws(() => old.state.TTY.stream_ops.read(old.stream, new Uint8Array(4), 0, 1), e => e.errno === 1006);
  assert.equal(old.state.PTY_pollTimeout, -1);
  assert.throws(() => fixed.state.TTY.stream_ops.read(fixed.stream, new Uint8Array(4), 0, 1), e => e.errno === 6);
  assert.equal(fixed.state.PTY_pollTimeout, 0);assert.deepEqual(fixed.timers, []);
});

test("blocking, readable and zero-length reads preserve their data semantics", () => {
  const r = runtime(), buffer = new Uint8Array(4);
  assert.throws(() => r.state.TTY.stream_ops.read(r.stream, buffer, 0, 1), e => e.errno === 1006);
  r.stream.flags = 2048;r.push([65, 66]);assert.equal(r.state.TTY.stream_ops.read(r.stream, buffer, 0, 1), 1);assert.equal(buffer[0], 65);
  assert.deepEqual(Array.from(r.state.PTY.read(4)), [66]);assert.equal(r.state.TTY.stream_ops.read(r.stream, buffer, 0, 0), 0);
});

test("already unread input wakes positive/negative waits without consuming bytes", async () => {
  for (const timeout of [1000, -1]) {
    const old = runtime("red");old.push([67]);old.state.PTY_pollTimeout = timeout;
    let completed = false;const pending = old.wait(timeout).then(value => { completed = true;return value; });
    await new Promise(resolve => setTimeout(resolve, 8));assert.equal(completed, false);old.state.PTY.signal("SIGINT");assert.equal(await pending, 1);
    const fixed = runtime();fixed.push([67]);assert.equal(await fixed.wait(timeout), 0);assert.deepEqual(fixed.timers, []);
    assert.equal(fixed.subscriptionCount(), 0);assert.deepEqual(Array.from(fixed.state.PTY.read(4)), [67]);
  }
});

test("later real input/signals dispose subscriptions and finite/zero waits preserve deadlines", async () => {
  const r = runtime();assert.equal(await r.wait(0), 2);assert.deepEqual(r.timers, []);
  assert.equal(await r.wait(5), 2);assert.deepEqual(r.timers, [5]);assert.equal(r.subscriptionCount(), 0);
  const pending = r.wait(-1);r.push([68]);assert.equal(await pending, 0);assert.equal(r.subscriptionCount(), 0);assert.deepEqual(Array.from(r.state.PTY.read(4)), [68]);
  const interrupted = r.wait(-1);r.state.PTY.signal("SIGINT");assert.equal(await interrupted, 1);assert.equal(r.subscriptionCount(), 0);
});

test("mixed-fd readiness is returned before a TTY wait in either descriptor order", () => {
  for (const fds of [[0, 7], [7, 0]]) {
    assert.equal(runtime("red").poll(10, fds), -1006);
    const fixed = runtime();assert.equal(fixed.poll(10, fds), 1);assert.deepEqual(fixed.timers, []);assert.deepEqual(fixed.calls, [-1]);
    assert.equal(fixed.state.HEAP16[fds.indexOf(7) * 4 + 3], 1);
  }
});

test("TTY-only and non-TTY/invalid descriptors preserve poll behavior", () => {
  const r = runtime();assert.equal(r.poll(0), 0);assert.equal(r.poll(20), -1006);assert.equal(r.state.PTY_pollTimeout, 20);
  assert.equal(r.poll(-1), -1006);assert.equal(r.state.PTY_pollTimeout, -1);r.push([69]);assert.equal(r.poll(10, [0, 7]), 2);
  assert.deepEqual(Array.from(r.state.PTY.read(4)), [69]);assert.equal(r.poll(20, [7]), 1);assert.equal(r.poll(20, [99]), 1);assert.equal(r.state.HEAP16[3], 32);
  assert.equal(r.poll(0, [-1]), 0);assert.equal(r.state.HEAP16[3], 0);
});

test("actual pthread proxies retain poll and five-argument select routing", () => {
  const r = runtime();r.state.ENVIRONMENT_IS_PTHREAD = true;const calls = [];
  r.state.proxyToMainThread = (...args) => { calls.push(args);return 23; };
  assert.equal(r.state.xterm_pty_old_poll(12, 2, 17), 23);assert.deepEqual(calls.at(-1).slice(1), [1, 12, 2, 17]);
  assert.equal(r.state.xterm_pty_old_newselect(3, 16, 24, 32, 40), 23);assert.deepEqual(calls.at(-1).slice(1), [1, 3, 16, 24, 32, 40]);
  assert.equal(r.state.___syscall__newselect(3, 16, 24, 32, 40), 23);assert.deepEqual(calls.at(-1).slice(1), [1, 3, 16, 24, 32, 40]);
});

test("select scans every fd before waiting and preserves fd sets across a wait", () => {
  const old = runtime("red");assert.equal(old.select(10, [0, 7]), -1006);
  const r = runtime();assert.equal(r.select(10, [0, 7]), 1);assert.equal(r.state.HEAP32[16 >> 2], 1 << 7);
  const original = r.state.FS.getStream;
  r.state.FS.getStream = fd => fd === 0 ? original(7) : fd === 7 ? r.stream : undefined;
  assert.equal(r.select(10, [0, 7]), 1);assert.equal(r.state.HEAP32[16 >> 2], 1);
  r.state.FS.getStream = original;
  assert.equal(r.select(0), 0);assert.equal(r.state.HEAP32[16 >> 2], 0);
  assert.equal(r.select(17), -1006);assert.equal(r.state.PTY_pollTimeout, 17);assert.equal(r.state.HEAP32[16 >> 2], 1);
  assert.equal(r.select(null), -1006);assert.equal(r.state.PTY_pollTimeout, -1);assert.equal(r.state.HEAP32[16 >> 2], 1);
});

test("select owns its timeval even without readfds and across the pthread proxy", () => {
  const r = runtime();
  assert.equal(r.select(19, [0], "except"), -1006);assert.equal(r.state.PTY_pollTimeout, 19);assert.equal(r.state.HEAP32[48 >> 2], 1);
  assert.equal(r.state.PTY_selectTimeout(64), 19);assert.equal(r.state.PTY_selectTimeout(0), -1);
  r.state.ENVIRONMENT_IS_PTHREAD = true;
  r.state.proxyToMainThread = () => { r.state.PTY_pollTimeout = 12345;return -1006; };
  let now = 0;const captured = [];
  r.state.performance = { now: () => now };
  r.state.PTY_waitForReadable = (callback, timeout) => { captured.push(timeout);now += timeout;callback(2); };
  assert.equal(r.state.___syscall__newselect(1, 0, 0, 48, 64), 0);assert.deepEqual(captured, [10, 9]);
  r.state.PTY_waitForReadable = (callback, timeout) => { captured.push(timeout);callback(1); };
  assert.equal(r.state.___syscall__newselect(1, 0, 0, 48, 0), -27);assert.equal(captured.at(-1), 10);
});

test("complete finite select timeout clears every supplied fd set", async () => {
  for (const kind of ["read", "except"]) {
    const r = runtime(), clock = controlledClock(r);assert.equal(r.select(5, [0], kind), -1006);
    const original = r.state.FS.getStream;
    r.state.FS.getStream = fd => fd === 7 ? { stream_ops: { poll: () => 0 } } : original(fd);
    r.state.HEAP32[16 >> 2] = 1;r.state.HEAP32[32 >> 2] = 1 << 7;r.state.HEAP32[48 >> 2] = 1;
    r.state.PTY_handleSleep = startAsync => new Promise(resolve => startAsync(resolve));
    const pending = r.state.___syscall__newselect(8, 16, 32, 48, 64);
    await clock.advance(5);
    assert.equal(await pending, 0);
    for (const ptr of [16, 32, 48]) { assert.equal(r.state.HEAP32[ptr >> 2], 0);assert.equal(r.state.HEAP32[(ptr + 4) >> 2], 0); }
    assert.equal(r.subscriptionCount(), 0);assert.equal(clock.now, 5);assert.equal(clock.pending, 0);
  }
});

test("complete select preserves ready results and interruption semantics", async () => {
  const ready = runtime();assert.equal(ready.select(5, [0, 7]), 1);
  ready.state.HEAP32[16 >> 2] = (1 << 7) | 1;
  ready.state.PTY_handleSleep = startAsync => new Promise(resolve => startAsync(resolve));
  assert.equal(await ready.state.___syscall__newselect(8, 16, 0, 0, 64), 1);assert.equal(ready.state.HEAP32[16 >> 2], 1 << 7);assert.deepEqual(ready.timers, []);
  const interrupted = runtime();assert.equal(interrupted.select(1000), -1006);
  interrupted.state.PTY_handleSleep = startAsync => new Promise(resolve => startAsync(resolve));
  const pending = interrupted.state.___syscall__newselect(1, 16, 0, 0, 64);
  interrupted.state.PTY.signal("SIGINT");assert.equal(await pending, -27);assert.equal(interrupted.state.HEAP32[16 >> 2], 1);assert.equal(interrupted.subscriptionCount(), 0);
});

test("wait proxy carries each caller timeout instead of the shared root timeout", async () => {
  for (const timeout of [0, 6, -1]) {
    const r = runtime();r.state.PTY_pollTimeout = 12345;r.state.HEAP32[8] = -1;r.state.PTY_waitForReadableWithAtomicImpl(8, timeout);
    if (timeout < 0) { assert.equal(r.state.HEAP32[8], -1);r.push([70]);await new Promise(resolve => setTimeout(resolve, 0)); }
    else await new Promise(resolve => setTimeout(resolve, timeout + 2));
    assert.equal(r.state.HEAP32[8], timeout < 0 ? 0 : 2);assert.deepEqual(r.timers, timeout > 0 ? [timeout] : []);
    r.state.ENVIRONMENT_IS_PTHREAD = true;let args;r.state.proxyToMainThread = (...value) => { args = value; };
    r.state.PTY_waitForReadableWithAtomicImpl(8, timeout, false);assert.deepEqual(args.slice(1), [0, 8, timeout, false]);
  }
});

test("generated PTY validation is read-only and rejects old emissions", () => {
  assert.throws(() => assertWasmPtySource(sources.get("red")), /pty_source_poll_scan/);
  assert.equal(assertWasmPtySource(sources.get("green")), sources.get("green"));
  assert.throws(() => assertWasmPtySource(sources.get("green").replace("PTY_pollWake.written(stream.node.pipe)", "0")), /pty_source_pipe_write/);
});

for (const wrapper of ["poll", "select"]) {
  test(`pure non-TTY ${wrapper} respects a finite empty-descriptor deadline`, async () => {
    const r = runtime(), clock = controlledClock(r), original = r.state.FS.getStream;
    r.state.FS.getStream = fd => fd === 7 ? { stream_ops: { poll: () => 0 } } : original(fd);
    r.state.PTY_handleSleep = start => new Promise(resolve => start(resolve));
    if (wrapper === "poll") r.poll(4, [7]); else r.select(4, [7]);
    let completed = false, value;
    const pending = Promise.resolve(wrapper === "poll" ? r.state.___syscall_poll(0, 1, 4)
      : r.state.___syscall__newselect(8, 16, 0, 0, 64)).then(result => {completed = true;value = result;});
    await Promise.resolve();
    assert.equal(completed, false, "A positive poll/select timeout must not return immediately just because all descriptors are pipes");
    await clock.advance(4); await pending;
    assert.equal(completed, true); assert.equal(value, 0); assert.equal(clock.pending, 0);
  });
}

for (const wrapper of ["poll", "select"]) {
  test(`pure non-TTY ${wrapper} sees late readiness without unrelated UART input`, async () => {
    const r=runtime(),clock=controlledClock(r),original=r.state.FS.getStream;let ready=false,completed=false,value;
    r.state.FS.getStream=fd=>fd===7?{stream_ops:{poll:()=>ready?1:0}}:original(fd);
    r.state.PTY_handleSleep=start=>new Promise(resolve=>start(resolve));
    if(wrapper==="poll")r.poll(-1,[7]);else r.select(null,[7]);
    const pending=Promise.resolve(wrapper==="poll"?r.state.___syscall_poll(0,1,-1):r.state.___syscall__newselect(8,16,0,0,0)).then(result=>{completed=true;value=result;});
    await Promise.resolve();assert.equal(completed,false);ready=true;await clock.advance(10);await pending;
    assert.equal(value,1);assert.equal(clock.pending,0);assert.equal(r.subscriptionCount(),0);assert.equal(r.state.PTY.readable,false);
  });
}

for (const wrapper of ["poll", "select"]) {
  test(`pure non-TTY ${wrapper} ignores prequeued unrelated UART bytes while waiting`, async () => {
    const r=runtime(),clock=controlledClock(r),original=r.state.FS.getStream;
    r.state.FS.getStream=fd=>fd===7?{stream_ops:{poll:()=>0}}:original(fd);
    r.push([65]);r.state.PTY_handleSleep=start=>new Promise(resolve=>start(resolve));
    const originalWait=r.state.PTY_waitForReadable;
    r.state.PTY_waitForReadable=(callback,...args)=>{let synchronous=true;const result=originalWait(type=>{assert.equal(synchronous,false,"Unmonitored queued UART bytes must not spin a pipe-only wait");callback(type);},...args);synchronous=false;return result;};
    if(wrapper==="poll")r.poll(4,[7]);else r.select(4,[7]);
    let completed=false;
    const pending=Promise.resolve(wrapper==="poll"?r.state.___syscall_poll(0,1,4):r.state.___syscall__newselect(8,16,0,0,64)).then(value=>{completed=true;return value;});
    await Promise.resolve();assert.equal(completed,false);await clock.advance(4);assert.equal(await pending,0);
    assert.deepEqual(Array.from(r.state.PTY.read(4)),[65]);assert.equal(clock.pending,0);assert.equal(r.subscriptionCount(),0);
  });
}

test("atomic wait proxy preserves queued-read defaults and explicit polling isolation", async () => {
  for (const allowQueuedInput of [true, false]) {
    const r=runtime(),clock=controlledClock(r);r.push([65]);r.state.HEAP32[8]=-1;
    r.state.PTY_waitForReadableWithAtomicImpl(8,4,allowQueuedInput);
    assert.equal(r.state.HEAP32[8],allowQueuedInput?0:-1);
    await clock.advance(4);assert.equal(r.state.HEAP32[8],allowQueuedInput?0:2);
    assert.deepEqual(Array.from(r.state.PTY.read(4)),[65]);assert.equal(clock.pending,0);assert.equal(r.subscriptionCount(),0);
  }
});

test("raw atomic wait sends its omitted queued-input default across a real thread", async () => {
  const root=runtime(),nodes=functions.get("green");root.push([65]);
  const code=["PTY_atomicIndex","PTY_waitForReadableWithAtomic"].map(name=>`globalThis.${name}=${nodes.get(name)};`).join("\n");
  const child=new Worker(`
    const {parentPort,workerData}=require('node:worker_threads'),vm=require('node:vm');
    const state={HEAP32:new Int32Array(workerData.heap),_malloc:()=>256};
    vm.createContext(state);vm.runInContext(workerData.code,state);
    state.PTY_waitForReadableWithAtomicImpl=(atomicIndex,timeout,allowQueuedInput)=>parentPort.postMessage({type:'wait',atomicIndex,timeout,allowQueuedInput});
    state.PTY_waitForReadableWithAtomic(value=>parentPort.postMessage({type:'result',value}),-1);
    parentPort.close();
  `,{eval:true,workerData:{heap:root.state.HEAP32.buffer,code}});
  try {
    const result=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("atomic_raw_read_default_test_timeout")),1000);
      child.on("error",error=>{clearTimeout(timer);reject(error);});
      child.on("message",message=>{
        if(message.type==="result"){clearTimeout(timer);resolve(message.value);return;}
        try {
          assert.equal(message.type,"wait");assert.equal(message.allowQueuedInput,true);
          root.state.PTY_waitForReadableWithAtomicImpl(message.atomicIndex,message.timeout,message.allowQueuedInput);
        } catch(error){clearTimeout(timer);reject(error);}
      });
    });
    assert.equal(result,0);assert.deepEqual(Array.from(root.state.PTY.read(4)),[65]);
    assert.equal(root.subscriptionCount(),0);assert.deepEqual(root.timers,[]);
  } finally {await child.terminate();}
});
