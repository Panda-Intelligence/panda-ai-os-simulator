import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { gunzipSync } from "node:zlib";
import createFatFs, * as FatFs from "js-fatfs";
import ts from "typescript";
import { studioSeedFonts } from "../scripts/studio-seed-fonts.mjs";

const source = readFileSync(new URL("../src/browserSimulatorRuntimeWorker.js", import.meta.url), "utf8");
const file = ts.createSourceFile("worker.js", source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
const workerCode = file.statements
  .filter(node => ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
    || (ts.isVariableStatement(node) && !node.getText(file).includes("createBrowserQemuPty")))
  .map(node => node.getText(file).replace(/^(?:const|let) /, "var ")).join("\n") + "\nglobalThis.RawSdImageDisk = RawSdImageDisk;";
const wasm = fileURLToPath(new URL("../node_modules/js-fatfs/dist/fatfs.wasm", import.meta.url));
const name = letter => `/PandaDev/${letter.repeat(64)}.pap`;

async function harness({ megabytes = 36 } = {}) {
  const stored = new Map();
  const results = new Map();
  let failPersist = false;
  const context = vm.createContext({
    Uint8Array, Uint32Array, DataView, ArrayBuffer, Map, Set, Promise, Error, Math, Number, Boolean, String, JSON, Date, TextEncoder, TextDecoder, URL,
    FatFs, fatFsWasmUrl: wasm, setInterval: () => 1, clearInterval() {},
    createFatFs,
    qemuPty: { flushOutput() {} },
    postMessage(event) { if (event.type === "result") results.set(event.requestId, event); },
    validateSdImageBytes() {},
    async writeSdImage(_open, _store, key, value) {
      if (failPersist) throw new Error("QuotaExceededError");
      stored.set(key, value.bytes.slice());
    },
    async deleteSdImage(_open, _store, key) { stored.delete(key); },
    async readSdImage() { return null; },
  });
  vm.runInContext(workerCode, context);
  const image = new Uint8Array(megabytes * 1024 * 1024);
  const ff = await createFatFs({ diskio: new context.RawSdImageDisk(image) });
  const work = ff.malloc(4096);
  assert.equal(ff.f_mkfs("", { fmt: FatFs.FM_FAT32 | FatFs.FM_SFD, n_fat: 1, align: 1, n_root: 0, au_size: 512 }, work, 4096), 0);
  const template = image.slice();
  context.runtimeManifest = { kind: "wasm-worker", qemuSdImage: "/seed.img" };
  context.fetchSdTemplateBytes = async () => template.slice();
  let sequence = 0;
  const call = async (type, options = {}) => {
    const requestId = ++sequence;
    await context[type]({ type, requestId, boardId: "mofei", ...options });
    return results.get(requestId);
  };
  return {
    context, stored, call, image: () => context.editableSdCard.bytes,
    failPersist(value) { failPersist = value; },
    free: () => context.withFatFileSystem(context.editableSdCard.bytes, fs => context.fatFreeSpace(fs)),
    async names(path) { return Array.from((await call("listSdDirectory", { path })).data.entries, entry => entry.name); },
  };
}

test("repeated previews keep one staged package and preserve every other file", async () => {
  const h = await harness();
  const keep = Uint8Array.from({ length: 5000 }, (_, index) => index % 251);
  assert.equal((await h.call("writeSdFile", { path: "/PandaApps/demo/state.json", bytes: keep })).ok, true);
  assert.equal((await h.call("writeSdFile", { path: "/PandaDev/notes.txt", bytes: keep })).ok, true);
  for (const letter of "ab") assert.equal((await h.call("writeSdFile", { path: name(letter), bytes: new Uint8Array(300_000) })).ok, true);
  let free;
  for (let run = 0; run < 30; run++) {
    const letter = (run % 16).toString(16);
    const staged = await h.call("stageStudioPackage", { path: name(letter), bytes: new Uint8Array(403_800).fill(run) });
    assert.equal(staged.ok, true, staged.error);
    const packages = (await h.names("/PandaDev")).filter(entry => entry.endsWith(".pap"));
    assert.deepEqual(packages, [`${letter.repeat(64)}.pap`]);
    const now = await h.free();
    if (run) assert.equal(now, free);
    free = now;
  }
  assert.deepEqual(new Uint8Array((await h.call("readSdFile", { path: "/PandaApps/demo/state.json" })).data.bytes), keep);
  assert.ok((await h.names("/PandaDev")).includes("notes.txt"));
  assert.match((await h.call("stageStudioPackage", { path: "/Photos/a.pap", bytes: keep })).error, /path_invalid/);
});

test("a package that does not fit reports sizes and leaves the card byte-identical", async () => {
  const h = await harness();
  assert.equal((await h.call("stageStudioPackage", { path: name("a"), bytes: new Uint8Array(1000) })).ok, true);
  const before = h.image().slice();
  const failed = await h.call("writeSdFile", { path: "/Photos/large.png", bytes: new Uint8Array(40 * 1024 * 1024) });
  assert.match(failed.error, /^browser_sd_card_full: needed=41943040 available=\d+$/);
  assert.deepEqual(Buffer.compare(h.image(), before), 0);
  const reserved = await h.call("writeSdFile", { path: "/Photos/small.png", bytes: new Uint8Array(1000), reserveBytes: 64 * 1024 * 1024 });
  assert.match(reserved.error, /^browser_sd_card_full: needed=1024 available=0$/);
  assert.deepEqual(Buffer.compare(h.stored.get("sdcard:mofei"), before), 0);
});

test("a failed save rolls the in-memory card back to the last saved bytes", async () => {
  const h = await harness();
  assert.equal((await h.call("stageStudioPackage", { path: name("a"), bytes: new Uint8Array(200_000) })).ok, true);
  const before = h.image().slice();
  h.failPersist(true);
  assert.match((await h.call("stageStudioPackage", { path: name("b"), bytes: new Uint8Array(300_000) })).error, /browser_sd_persist_failed/);
  assert.deepEqual(Buffer.compare(h.image(), before), 0);
  h.failPersist(false);
  assert.equal((await h.call("stageStudioPackage", { path: name("b"), bytes: new Uint8Array(300_000) })).ok, true);
});

test("staging replaces a stale FSInfo free count with the real one", async () => {
  const h = await harness();
  assert.equal((await h.call("stageStudioPackage", { path: name("a"), bytes: new Uint8Array(1000) })).ok, true);
  const expected = await h.free();
  const view = new DataView(h.image().buffer);
  const info = view.getUint16(48, true) * 512;
  view.setUint32(info + 488, 100, true);
  assert.equal(await h.free(), 100 * 512);
  assert.equal((await h.call("stageStudioPackage", { path: name("b"), bytes: new Uint8Array(1000) })).ok, true);
  assert.equal(await h.free(), expected);
});

test("reset discards the running card without saving it and keeps other boards", async () => {
  const h = await harness();
  await h.call("stageStudioPackage", { path: name("a"), bytes: new Uint8Array(1000) });
  h.stored.set("sdcard:s37uc", Uint8Array.of(1));
  h.context.activeSdCard = { path: "/sd.img", storageKey: "sdcard:mofei", templateFingerprint: "x" };
  h.context.qemuInstance = { FS: { readFile: () => assert.fail("a discarded card must not be read back") } };
  h.context.running = true;
  h.failPersist(true);
  const reset = await h.call("resetSdImage");
  assert.equal(reset.ok, true, reset.error);
  assert.equal(h.context.running, false);
  assert.deepEqual([...h.stored.keys()], ["sdcard:s37uc"]);
  assert.equal(h.context.editableSdCard, null);
  assert.deepEqual(await h.names("/"), []);
});

test("Studio seed fonts omit reader-only packs and the unopened stream source", () => {
  assert.deepEqual(studioSeedFonts({ packs: [{ file: "ui.mfp" }, { file: "reader.mfp", optional: true }], streamSources: [{ file: "source.otf" }] }), ["ui.mfp"]);
});

test("the Studio seed has both import folders and refuses to ship without install headroom", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "studio-seed-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const fonts = join(work, "resources/.murphy/fonts");
  mkdirSync(fonts, { recursive: true });
  const build = output => spawnSync(process.execPath, ["scripts/create-studio-seed.mjs", join(work, output), join(work, "resources")], { cwd: new URL("../", import.meta.url), encoding: "utf8" });
  writeFileSync(join(fonts, "small.mfp"), new Uint8Array(1024));
  const created = build("seed.img.gz");
  assert.equal(created.status, 0, created.stderr);
  assert.ok(JSON.parse(created.stdout).freeBytes >= 32 * 1024 * 1024);
  const h = await harness();
  const image = new Uint8Array(gunzipSync(readFileSync(join(work, "seed.img.gz"))));
  const names = await h.context.withFatFileSystem(image, fs => h.context.readFatDirectory(fs, "/").map(entry => entry.name));
  assert.deepEqual(Array.from(names).sort(), [".murphy", "PandaDev", "Photos", "Study"]);
  writeFileSync(join(fonts, "large.mfp"), new Uint8Array(100 * 1024 * 1024));
  assert.match(build("full.img.gz").stderr, /studio_seed_free_space_low/);
});
