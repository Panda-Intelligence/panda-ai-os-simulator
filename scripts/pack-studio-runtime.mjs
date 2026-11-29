import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageExistingRuntime } from "./pack-existing-runtime.mjs";

const simulator = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const base = "/studio-simulator/";
const rootPattern = /^04[0-9a-f]{128}$/;

export function readStudioGuestTrust(qemuDir, productionRootPublicKeyHex) {
  const development = JSON.parse(readFileSync(join(simulator, "contracts/studio-development-trust.json"), "utf8"));
  if (!rootPattern.test(productionRootPublicKeyHex) || productionRootPublicKeyHex === development.rootPublicKeyHex) {
    throw new Error("studio_production_root_invalid");
  }
  const manifest = JSON.parse(readFileSync(join(qemuDir, "qemu-wasm-artifacts.json"), "utf8"));
  const boards = {};
  const configs = new Map();
  for (const board of ["mofei", "s37uc"]) {
    const entry = manifest.boards?.[board];
    if (entry?.status !== "ready") throw new Error(`studio_firmware_missing:${board}`);
    const binary = readFileSync(join(qemuDir, entry.firmware.bin.fileName));
    const symbols = readFileSync(join(qemuDir, entry.firmware.symbols.fileName), "utf8");
    const config = readFileSync(join(qemuDir, `sdkconfig-${board}`), "utf8");
    if (!binary.includes(Buffer.from(productionRootPublicKeyHex))
      || !binary.includes(Buffer.from(development.rootPublicKeyHex))
      || !symbols.includes("verifySchemaV2Archive")
      || !config.split(/\r?\n/).includes(`CONFIG_PANDA_APP_PACKAGE_TRUST_ROOT_PUBLIC_KEY_HEX="${productionRootPublicKeyHex}"`)
      || !config.split(/\r?\n/).includes(`CONFIG_PANDA_SIMULATOR_APP_PREVIEW_ROOT_PUBLIC_KEY_HEX="${development.rootPublicKeyHex}"`)
      || !/^CONFIG_PANDA_DEBUG_CONSOLE=y$/m.test(config)
      || !/^CONFIG_ESP_CONSOLE_UART_DEFAULT=y$/m.test(config)) throw new Error(`studio_verifier_image_invalid:${board}`);
    const path = `simulator-runtime/qemu/sdkconfig-${board}`;
    const bytes = Buffer.from(config);
    configs.set(path, bytes);
    boards[board] = { firmwareSha256: sha(binary), sdkconfigSha256: sha(bytes), sdkconfig: base + path, sourceRevision: entry.provenance.sourceRevision };
  }
  return {
    trust: {
      schemaVersion: 2, scope: "studio-simulator-only", verifierEnabled: true,
      rootPublicKeyHex: productionRootPublicKeyHex, previewRootPublicKeyHex: development.rootPublicKeyHex,
      deviceBinding: "simulator", trustedTime: "host-utc", boards,
      warning: "Public preview trust is simulator-only. Never use the preview root on physical devices.",
    },
    configs,
  };
}

export function packageStudioRuntime(options) {
  const { trust, configs } = readStudioGuestTrust(options.qemuDir, options.productionRootPublicKeyHex);
  const result = packageExistingRuntime({ ...options, basePath: base, requireBoards: "mofei,s37uc", sdRawBytes: 128 * 1024 * 1024 });
  const webManifestPath = join(options.outputDir, "manifest.json");
  const webManifest = JSON.parse(readFileSync(webManifestPath, "utf8"));
  const indexPath = join(options.outputDir, webManifest.runtime.artifactManifest.slice(base.length));
  const index = JSON.parse(readFileSync(indexPath, "utf8"));
  for (const [path, bytes] of configs) {
    writeFileSync(join(options.outputDir, path), bytes);
    index.artifacts.push({ path, bytes: bytes.length, sha256: sha(bytes) });
  }
  const indexBytes = Buffer.from(JSON.stringify(index, null, 2) + "\n");
  writeFileSync(indexPath, indexBytes);
  webManifest.runtime.source.artifactManifestSha256 = sha(indexBytes);
  webManifest.runtime.clockProfile = "studio-functional-icount-v1";
  writeFileSync(webManifestPath, JSON.stringify(webManifest, null, 2) + "\n");
  writeFileSync(join(options.outputDir, "simulator-trust.json"), JSON.stringify(trust, null, 2) + "\n");
  return { ...result, runtimeReady: true, executionQualified: false };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  const keys = { "--qemu-dir": "qemuDir", "--ui-dir": "uiDir", "--output-dir": "outputDir", "--sd-image": "sdImage", "--production-root-hex": "productionRootPublicKeyHex" };
  for (let i = 0; i < args.length; i += 2) {
    const key = keys[args[i]];
    if (!key || !args[i + 1] || options[key]) throw new Error("Usage: pack-studio-runtime.mjs --qemu-dir DIR --ui-dir DIR --output-dir DIR --sd-image FILE --production-root-hex HEX");
    options[key] = key === "productionRootPublicKeyHex" ? args[i + 1] : resolve(args[i + 1]);
  }
  if (Object.keys(options).length !== Object.keys(keys).length) throw new Error("studio_runtime_explicit_inputs_required");
  console.log(JSON.stringify(packageStudioRuntime(options)));
}
