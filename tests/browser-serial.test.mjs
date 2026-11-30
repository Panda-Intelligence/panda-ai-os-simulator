import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { functionalClockArgs } from "../src/browserQemuPlatform.js";

const source = readFileSync(new URL("../src/browserSimulatorRuntimeWorker.js", import.meta.url), "utf8")
  .replace(/^import[^\n]+\n/gm, "");

function runtime() {
  const messages = [];
  const worker = runInNewContext(`${source}\n({ start: startQemuMain, stop: stopRuntime, pty: qemuPty });`, {
    addEventListener() {}, postMessage: message => messages.push(message), TextDecoder, functionalClockArgs,
  });
  assert.equal(messages.shift().type, "ready");
  const write = bytes => worker.pty.write(Array.from(bytes));
  const devices = new Map();
  const streams = new Map([0, 1, 2].map(fd => [fd, { fd, path: "/dev/tty", write }]));
  const FS = {
    getStream: fd => streams.get(fd),
    close: stream => streams.delete(stream.fd),
    analyzePath: path => ({ exists: devices.has(path) }),
    unlink: path => devices.delete(path),
    createDevice(parent, name, _input, output) {
      devices.set(parent + "/" + name, bytes => { for (const byte of bytes) output(byte); });
    },
    open(path) {
      let fd = 0;
      while (streams.has(fd)) fd++;
      const stream = { fd, path, write: devices.get(path) };
      assert.equal(typeof stream.write, "function");
      streams.set(fd, stream);
      return stream;
    },
  };
  const encode = text => new TextEncoder().encode(text);
  return {
    streams,
    start(run) { worker.start({ FS, callMain: () => run((fd, bytes) => streams.get(fd).write(bytes)) }, "/guest.elf", null, null, []); },
    stop() { return worker.stop(1, false); },
    encode,
    serial() { return messages.filter(message => message.type === "serialLog").map(message => message.payload).join(""); },
  };
}

test("guest RuntimeRunning stays parseable when QEMU diagnostics arrive between UART writes", () => {
  const response = { schemaVersion: 1, requestId: "pos_consent_3", operation: "runtime", state: "running", ok: true,
    terminal: false, error: "", appId: "app.example.consent", version: "1.0.0", packageDigest: "sha256:" + "a".repeat(64) };
  const prefix = `POS_APP:${response.requestId}:`;
  const text = prefix + JSON.stringify(response) + "\r\n";
  const diagnostic = "[MOFEI-SIM] touch_queue raw=40,152 action=1 touch_id=0 depth=1\n";
  for (const split of [prefix.length + 2, text.indexOf("schemaVersion") + 8, text.length - 3]) {
    const r = runtime(), stdin = r.streams.get(0), stdout = r.streams.get(1);
    r.start(write => {
      write(1, r.encode(text.slice(0, split)));
      write(2, r.encode(diagnostic));
      write(1, r.encode(text.slice(split)));
    });
    const output = r.serial();
    const line = output.split(/\r?\n/).find(line => line.includes(prefix));
    assert.ok(line);
    assert.deepEqual(JSON.parse(line.slice(line.indexOf(prefix) + prefix.length)), response);
    assert.ok(output.includes(diagnostic));
    assert.equal(r.streams.get(0), stdin);
    assert.equal(r.streams.get(1), stdout);
  }
});

test("guest UTF-8 survives a code point split while diagnostic output stays separate", () => {
  const r = runtime(), text = "guest 文字\n", bytes = r.encode(text);
  const split = r.encode("guest ").length + 1;
  r.start(write => {
    write(1, bytes.subarray(0, split));
    write(2, r.encode("diagnostic\n"));
    write(1, bytes.subarray(split));
  });
  const output = r.serial();
  assert.ok(output.includes(text));
  assert.ok(output.includes("diagnostic\n"));
  assert.ok(!output.includes("\ufffd"));
});

test("stop retains both unterminated output tails after durable runtime cleanup", async () => {
  const r = runtime();
  r.start(write => {
    write(1, r.encode("guest tail"));
    write(2, r.encode("diagnostic tail"));
  });
  assert.ok(!r.serial().includes("guest tail"));
  assert.ok(!r.serial().includes("diagnostic tail"));
  await r.stop();
  assert.ok(r.serial().includes("guest tail"));
  assert.ok(r.serial().includes("diagnostic tail"));
});

test("restarting the same module routes stderr once and retains its input and UART descriptors", () => {
  const r = runtime(), stdin = r.streams.get(0), stdout = r.streams.get(1);
  r.start(write => write(2, r.encode("first diagnostic\n")));
  r.start(write => write(2, r.encode("second diagnostic\n")));
  assert.equal(r.serial().split("first diagnostic").length - 1, 1);
  assert.equal(r.serial().split("second diagnostic").length - 1, 1);
  assert.equal(r.streams.get(0), stdin);
  assert.equal(r.streams.get(1), stdout);
});
