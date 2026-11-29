import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { packageStudioRuntime, readStudioGuestTrust } from "../scripts/pack-studio-runtime.mjs";

const overlay = readFileSync(new URL("../contracts/sdkconfig.studio-simulator", import.meta.url), "utf8");
const productionRootPublicKeyHex = /^CONFIG_PANDA_APP_PACKAGE_TRUST_ROOT_PUBLIC_KEY_HEX="(04[0-9a-f]{128})"$/m.exec(overlay)[1];
const previewRootPublicKeyHex = JSON.parse(readFileSync(new URL("../contracts/studio-development-trust.json", import.meta.url))).rootPublicKeyHex;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const revision = "a".repeat(40);
const framebufferSymbols = ["pandaSimulatorPublishFramebuffer", "pandaSimulatorFramebuffer"];

function fixture({ engineSymbols = framebufferSymbols } = {}) {
  const root = mkdtempSync(join(tmpdir(), "studio-trust-pack-"));
  const qemuDir = join(root, "qemu");
  const uiDir = join(root, "dist");
  const outputDir = join(root, "output");
  mkdirSync(qemuDir); mkdirSync(uiDir);
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>asset contract fixture</title>");
  const artifact = (name, bytes) => {
    writeFileSync(join(qemuDir, name), bytes);
    return { fileName: name, relativePath: name, bytes: Buffer.byteLength(bytes), sha256: digest(bytes) };
  };
  const wrappers = `function ffi_call_js(cif,fn,rvalue,avalue){var orig_stack_ptr=stackSave();var cur_stack_ptr=orig_stack_ptr;var args=[],ret_by_arg=false,rtype_id=1;stackRestore(cur_stack_ptr);var result=getWasmTableEntry(fn).apply(null,args);stackRestore(orig_stack_ptr);return result;}function invoke_iii(index,a1,a2){var sp=stackSave();try{return dynCall_iii(index,a1,a2);}catch(e){stackRestore(sp);if(e!==e+0)throw e;_setThrew(1,0);}}`;
  const qemuScript = wrappers + 'function _mofei_wasm_ipc_send(channel,flags,payloadPtr,payloadLen){if(typeof Module["_mofeiWasmIpcSend"]==="function"){Module["_mofeiWasmIpcSend"](channel>>>0,flags>>>0,payloadPtr>>>0,payloadLen>>>0)}};var knownHandlers=[];export default Module;';
  const artifacts = [artifact("qemu-system-xtensa.js", qemuScript), ...[
    "qemu-system-xtensa.wasm", "qemu-system-xtensa.worker.js", "bootloader.bin", "partition-table.bin", "ota_data_initial.bin", "esp32s3_rev0_rom.bin",
  ].map(name => artifact(name, name.endsWith(".wasm") ? engineSymbols.join("\0") + "\0" : "fixture"))];
  const manifest = { schemaVersion: 2, status: "ready", target: "xtensa-softmmu", sourceRevision: revision, artifacts, boards: {} };
  for (const [board, buildBoard, width, height] of [["mofei", "default", 800, 480], ["s37uc", "s37uc", 416, 240]]) {
    const firmware = {
      bin: artifact(`${board}.bin`, productionRootPublicKeyHex + "\n" + previewRootPublicKeyHex),
      kernel: artifact(`${board}.img`, "kernel"), symbols: artifact(`${board}.symbols`, ["verifySchemaV2Archive", ...framebufferSymbols].join("\n")),
    };
    manifest.boards[board] = { status: "ready", buildBoard, framebuffer: { width, height, format: "mono1" }, firmware,
      provenance: { board: buildBoard, sourceRevision: revision, sourceElfSha256: "b".repeat(64), sourceBinSha256: firmware.bin.sha256,
        publishedBinSha256: firmware.bin.sha256, publishedKernelSha256: firmware.kernel.sha256, publishedSymbolsSha256: firmware.symbols.sha256 } };
    writeFileSync(join(qemuDir, `sdkconfig-${board}`), overlay + "\nCONFIG_ESP_CONSOLE_UART_DEFAULT=y\n");
  }
  const save = () => writeFileSync(join(qemuDir, "qemu-wasm-artifacts.json"), JSON.stringify(manifest));
  save();
  return { root, qemuDir, uiDir, outputDir, productionRootPublicKeyHex, manifest, save,
    cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("Studio packing preserves both roots and hashed guest configuration assets", () => {
  const f = fixture();
  try {
    const sdImage = join(f.root, "seed.img.gz");
    writeFileSync(sdImage, gzipSync(Buffer.alloc(128 * 1024 * 1024)));
    packageStudioRuntime({ ...f, sdImage });
    const trust = JSON.parse(readFileSync(join(f.outputDir, "simulator-trust.json")));
    assert.equal(trust.schemaVersion, 2);
    assert.equal(trust.rootPublicKeyHex, productionRootPublicKeyHex);
    assert.equal(trust.previewRootPublicKeyHex, previewRootPublicKeyHex);
    assert.equal(trust.deviceBinding, "simulator");
    assert.equal(trust.trustedTime, "host-utc");
    const manifest = JSON.parse(readFileSync(join(f.outputDir, "manifest.json")));
    const indexBytes = readFileSync(join(f.outputDir, manifest.runtime.artifactManifest.replace(/^\/studio-simulator\//, "")));
    const index = JSON.parse(indexBytes);
    assert.equal(manifest.runtime.source.artifactManifestSha256, digest(indexBytes));
    for (const board of ["mofei", "s37uc"]) {
      const path = trust.boards[board].sdkconfig.replace(/^\/studio-simulator\//, "");
      const bytes = readFileSync(join(f.outputDir, path));
      assert.equal(trust.boards[board].sdkconfigSha256, digest(bytes));
      assert.deepEqual(index.artifacts.find(entry => entry.path === path), { path, bytes: bytes.length, sha256: digest(bytes) });
    }
  } finally { f.cleanup(); }
});

for (const scenario of ["production-root-missing", "preview-root-missing", "primary-config-mismatch", "preview-config-mismatch", "verifier-disabled", "console-disabled"]) {
  test(`Studio guest trust rejects ${scenario} before replacing output`, () => {
    const f = fixture();
    try {
      mkdirSync(f.outputDir);
      const existing = join(f.outputDir, "manifest.json");
      writeFileSync(existing, "retained output");
      const bin = join(f.qemuDir, f.manifest.boards.mofei.firmware.bin.fileName);
      const config = join(f.qemuDir, "sdkconfig-mofei");
      if (scenario === "production-root-missing") writeFileSync(bin, previewRootPublicKeyHex);
      if (scenario === "preview-root-missing") writeFileSync(bin, productionRootPublicKeyHex);
      if (scenario === "primary-config-mismatch") writeFileSync(config, readFileSync(config, "utf8").replace(productionRootPublicKeyHex, "04" + "1".repeat(128)));
      if (scenario === "preview-config-mismatch") writeFileSync(config, readFileSync(config, "utf8").replace(previewRootPublicKeyHex, "04" + "2".repeat(128)));
      if (scenario === "verifier-disabled") writeFileSync(join(f.qemuDir, f.manifest.boards.mofei.firmware.symbols.fileName), "no verifier");
      if (scenario === "console-disabled") writeFileSync(config, readFileSync(config, "utf8").replace("CONFIG_PANDA_DEBUG_CONSOLE=y", "# CONFIG_PANDA_DEBUG_CONSOLE is not set"));
      assert.throws(() => packageStudioRuntime(f), /studio_verifier_image_invalid:mofei/);
      assert.equal(readFileSync(existing, "utf8"), "retained output");
    } finally { f.cleanup(); }
  });
}

test("Studio packing requires an explicit production root distinct from public preview trust", () => {
  const f = fixture();
  try {
    assert.throws(() => readStudioGuestTrust(f.qemuDir), /studio_production_root_invalid/);
    assert.throws(() => readStudioGuestTrust(f.qemuDir, previewRootPublicKeyHex), /studio_production_root_invalid/);
    assert.notEqual(productionRootPublicKeyHex, previewRootPublicKeyHex);
    assert.match(overlay, new RegExp(`CONFIG_PANDA_SIMULATOR_APP_PREVIEW_ROOT_PUBLIC_KEY_HEX="${previewRootPublicKeyHex}"`));
  } finally { f.cleanup(); }
});

for (const engineSymbols of [
  ["murphySimulatorPublishFramebuffer", "murphySimulatorFramebuffer"],
  ["pandaSimulatorPublishFramebuffer"],
  ["pandaSimulatorFramebuffer", "pandaSimulatorPublishFramebufferExtra"],
]) {
  test(`canonical Studio guests reject incompatible engine lookup bytes: ${engineSymbols.join(",")}`, () => {
    const f = fixture({ engineSymbols });
    try {
      mkdirSync(f.outputDir);
      const prior = join(f.outputDir, "manifest.json");
      writeFileSync(prior, "prior package");
      assert.throws(() => packageStudioRuntime(f), /engine_guest_framebuffer_symbols_missing:mofei:.*rebuild the QEMU WASM engine/);
      assert.equal(readFileSync(prior, "utf8"), "prior package");
    } finally { f.cleanup(); }
  });
}
