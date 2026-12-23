import { romClockLoaderArgs, functionalClockArgs, installUc8253cDevice, uc8253cRgbaToWire } from "./browserQemuPlatform.js";
import { prepareSimulatedLocationImage } from "./simulatorLocation.ts";
import { deleteSdImage, readSdImage, validateSdImageBytes, writeSdImage } from "../public/simulator-runtime/sd-card-store.js";
import createFatFs, * as FatFs from "js-fatfs";
import fatFsWasmUrl from "js-fatfs/dist/fatfs.wasm?url";

const RUNTIME_STATUS_READY = "ready";
const RUNTIME_STATUS_RUNNING = "running";
const QEMU_ARTIFACT_MISSING = "qemu_wasm_artifact_missing";
const QEMU_START_FAILED = "qemu_wasm_start_failed";
const FLASH_SIZE_BYTES = 16 * 1024 * 1024;
const BOOTLOADER_OFFSET = 0x0000;
const PARTITION_TABLE_OFFSET = 0x8000;
const PARTITION_ENTRY_SIZE = 32;
const PARTITION_MAGIC = 0x50aa;
const PARTITION_END_MAGIC = 0xebeb;
const IPC_FRAMEBUFFER_CHANNEL = 0x01;
const FB_FLAG_PARTIAL = 0x01;
const FB_FLAG_GRAY16 = 0x02;
const IPC_DEBUG_CHANNEL = 0x02;
const IPC_CONTROL_CHANNEL = 0x06;
const PERIPHERAL_CONTROL_MIN_PAYLOAD = 10;
const PERIPHERAL_CONTROL_MAX_PAYLOAD = 64;
const SD_CARD_DB_NAME = "panda-browser-simulator-sd-card";
const SD_CARD_DB_VERSION = 1;
const SD_CARD_STORE_NAME = "images";
const SD_CARD_PERSIST_INTERVAL_MS = 15000;
const SD_CARD_FILE_CHUNK_BYTES = 64 * 1024;
const SD_CARD_SECTOR_SIZE_DEFAULT = 512;
const SD_CARD_FULL = "browser_sd_card_full";
const STUDIO_PACKAGE_DIRECTORY = "/PandaDev";
const STUDIO_PACKAGE_NAME = /^[0-9a-f]{64}\.pap$/;
const qemuIpcOwner = { instance: null };

let runtimeManifest = null;
let qemuModulePromise = null;
let qemuInstance = null;
let flushQemuStderr = null;
const qemuPty = createBrowserQemuPty();

let running = false;
let lastBoardId = "mofei";
let activeSdCard = null;
let editableSdCard = null;
let cachedSdTemplate = null;
const SD_TEMPLATE_CACHE_NAME = "panda-browser-simulator-sd-template-v1";
let sdCardPersistTimer = null;
let sdCardPersistPromise = null;
let sdCardPersistRequested = false;
let sdCardPersistReason = "interval";

postMessage({
  type: "ready",
  manifest: {
    kind: "wasm-worker",
    status: RUNTIME_STATUS_READY,
    workerScript: "/simulator/app/simulator-runtime/browser-simulator-worker.js",
    firmwareArtifact: null,
  },
});

// One command owns mutable runtime/SD state until its async work completes.
// A bounded queue prevents start/import or two imports from racing across awaits.
let commandTail = Promise.resolve();
let queuedCommands = 0;
let queuedBytes = 0;
addEventListener("message", (event) => {
  const command = event.data;
  const bytes = command?.bytes?.byteLength ?? 0;
  if (queuedCommands >= 16 || !Number.isSafeInteger(bytes) || bytes < 0 || queuedBytes + bytes > 256 * 1024 * 1024) {
    result(command?.requestId, false, undefined, "browser_runtime_command_queue_full");
    return;
  }
  ++queuedCommands;
  queuedBytes += bytes;
  commandTail = commandTail.then(() => handleCommand(command)).catch((error) => {
    result(command?.requestId, false, undefined, sdErrorMessage(error));
  }).finally(() => { --queuedCommands; queuedBytes -= bytes; });
});

async function handleCommand(command) {
  if (!command || typeof command !== "object" || typeof command.type !== "string") {
    emitError("Ignoring malformed browser simulator runtime command.");
    return;
  }

  if (command.manifest && typeof command.manifest === "object") {
    runtimeManifest = command.manifest;
  }

  switch (command.type) {
    case "start":
      await startRuntime(command);
      return;
    case "fullReboot":
      await startRuntime(command);
      return;
    case "stop":
      await stopRuntime(command.requestId, true);
      return;
    case "releaseButtons":
      releaseButtons();
      result(command.requestId, true, running ? "released" : "not_running");
      return;
    case "serialLine":
      {
        const error = sendSerialLine(command.line);
        result(command.requestId, !error, error ? undefined : "serial_line_sent", error);
      }
      return;
    case "injectButton":
      injectButton(command.buttonId, command.pressed);
      result(command.requestId, true, running ? "button_injected" : "not_running");
      return;
    case "injectTouch":
      injectTouch(command.input);
      result(command.requestId, true, running ? "touch_injected" : "not_running");
      return;
    case "peripheralControl":
      {
        const error = injectPeripheralControl(command.payload);
        if (error) {
          result(command.requestId, false, undefined, error);
        } else {
          result(command.requestId, true, "control_injected");
        }
      }
      return;
    case "listSdDirectory":
      await listSdDirectory(command);
      return;
    case "readSdFile":
      await readSdFile(command);
      return;
    case "writeSdFile":
      await writeSdFile(command);
      return;
    case "createSdDirectory":
      await createSdDirectory(command);
      return;
    case "deleteSdPath":
      await deleteSdPath(command);
      return;
    case "stageStudioPackage":
      await stageStudioPackage(command);
      return;
    case "resetSdImage":
      await resetSdImage(command);
      return;
    case "exportSdImage":
      await exportSdImage(command);
      return;
    case "importSdImage":
      await importSdImage(command);
      return;
    default:
      result(command.requestId, false, undefined, `unsupported_command:${command.type}`);
  }
}

async function startRuntime(command) {
  lastBoardId = command.boardId || lastBoardId;
  if (running) {
    result(command.requestId, true, "already_running");
    return;
  }

  const manifest = runtimeManifest;
  if (!manifest || manifest.kind !== "wasm-worker") {
    result(command.requestId, false, undefined, "browser_wasm_runtime_manifest_missing");
    return;
  }

  if (
    !manifest.qemuScript ||
    !manifest.qemuWasm ||
    !manifest.qemuKernel ||
    !manifest.qemuSymbols ||
    !manifest.qemuBootloader ||
    !manifest.qemuPartitionTable ||
    !manifest.qemuOtaData
  ) {
    result(command.requestId, false, undefined, QEMU_ARTIFACT_MISSING);
    return;
  }

  try {
    const boardArtifacts = manifest.firmwareArtifacts ? manifest.firmwareArtifacts[lastBoardId] : null;
    const defaultBoard = lastBoardId === "mofei" || lastBoardId === "s3r8";
    if (!boardArtifacts && !defaultBoard) {
      result(
        command.requestId,
        false,
        undefined,
        `Browser simulator firmware for '${lastBoardId}' is missing; rebuild with apps/panda-os/tools/release-beta.sh`,
      );
      return;
    }
    if (boardArtifacts && command.firmwarePath && command.firmwarePath !== boardArtifacts.bin) {
      result(command.requestId, false, undefined, `firmware path does not match the '${lastBoardId}' board artifact`);
      return;
    }
    const firmwareUrl = command.firmwarePath || (boardArtifacts && boardArtifacts.bin) || manifest.firmwareArtifact;
    const kernelUrl = (boardArtifacts && boardArtifacts.kernel) || manifest.qemuKernel;
    const symbolsUrl = (boardArtifacts && boardArtifacts.symbols) || manifest.qemuSymbols;
    emitProgress("boot", "fetching_firmware", 12);
    const firmware = await fetchFirmware(firmwareUrl);
    emitProgress("boot", "fetching_runtime", 32);
    const kernel = await fetchKernel(kernelUrl);
    const symbols = await fetchSymbols(symbolsUrl);
    const bootloader = await fetchBootloader(boardArtifacts?.bootloader || manifest.qemuBootloader);
    const partitionTable = await fetchPartitionTable(boardArtifacts?.partitionTable || manifest.qemuPartitionTable);
    const otaData = await fetchOtaData(boardArtifacts?.otaData || manifest.qemuOtaData);
    const flashImage = buildFlashImage({ bootloader, partitionTable, otaData, firmware });
    const rom = await fetchRom(manifest.qemuRom);
    const clockArgs = romClockLoaderArgs(rom.bytes);
    emitProgress("boot", "mounting_sd", 55);
    const sdImage = await loadEditableSdCard(manifest, lastBoardId);
    if (sdImage?.templateConflict) {
      throw new Error("browser_sd_card_template_conflict");
    }
    await prepareSimulatedLocationImage(sdImage, withFatFileSystem, writeFatFile);
    emitProgress("boot", "starting_qemu", 75);
    qemuInstance = await loadQemuModule(manifest, firmware, kernel, symbols, bootloader, partitionTable, otaData, flashImage, rom, sdImage);
    startQemuMain(qemuInstance, kernel.path, flashImage.path, sdImage?.path ?? null, clockArgs);
    emitProgress("boot", "waiting_frame", 90);
    running = true;
    log("[browser-qemu] simulated location: London (Europe/London); no host geolocation requested");
    log(`[browser-qemu] qemu-wasm runtime loaded for board=${lastBoardId}`);
    log(`[browser-qemu] firmware artifact=${firmwareUrl || "default"}`);
    log(`[browser-qemu] kernel artifact=${kernelUrl || "default"}`);
    log(`[browser-qemu] symbols artifact=${symbolsUrl || "default"}`);
    log(`[browser-qemu] flash image mounted=${flashImage.path}`);
    log(`[browser-qemu] rom artifact=${manifest.qemuRom || "default"}`);
    log(
      sdImage
        ? `[browser-qemu] SD image mounted=${describeSdImageArtifact(manifest.qemuSdImage)}${sdImage.persisted ? " (persisted browser image)" : " (template image)"}`
        : "[browser-qemu] SD image unavailable; booting without browser SD card image.",
    );
    startSdCardPersistence();
    result(command.requestId, true, "started");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitError(`${QEMU_START_FAILED}: ${message}`);
    result(command.requestId, false, undefined, `${QEMU_START_FAILED}:${message}`);
  }
}

async function stopRuntime(requestId, emitResult) {
  stopSdCardPersistence();
  try {
    await persistActiveSdCard("stop");
  } catch (error) {
    if (running) startSdCardPersistence();
    throw error;
  }
  running = false;
  qemuPty.flushOutput();
  if (flushQemuStderr) flushQemuStderr();
  qemuIpcOwner.instance = null;
  qemuInstance = null;
  qemuModulePromise = null;
  if (emitResult) {
    result(requestId, true, "stopped");
  }
}

function qemuSimBoardFor(boardId) {
  // Read Pico uses its own QEMU board kind: its SD card is on SDMMC, which the LilyGo kind does not attach.
  if (boardId === "eego-a4") {
    return "lilygo-t5s3-pro";
  }
  return boardId === "mofei" ? "mofei" : boardId;
}

async function loadQemuModule(manifest, firmware, kernel, symbols, bootloader, partitionTable, otaData, flashImage, rom, sdImage) {
  if (qemuModulePromise) {
    return qemuModulePromise;
  }

  qemuModulePromise = (async () => {
    await assertFetchOk(manifest.qemuWasm, "qemu wasm");
    await assertFetchOk(manifest.qemuScript, "qemu module script");

    self._mofeiWasmIpcSend = function _workerBridge(channel, flags, payloadPtr, payloadLen) {
      handleQemuIpc(qemuIpcOwner.instance, channel, flags, payloadPtr, payloadLen);
    };

    const qemuModule = await import(cacheBustUrl(absoluteUrl(manifest.qemuScript)));
    const factory = qemuModule.default;
    const qemuSimBoard = qemuSimBoardFor(lastBoardId);
    if (typeof factory === "function") {
      return factory({
        noInitialRun: true,
        noExitRuntime: true,
        ENV: {
          MOFEI_ROM_BINARY: rom.path,
          MOFEI_FIRMWARE_ELF: kernel.path,
          MOFEI_FIRMWARE_SYMBOLS: symbols.path,
          MOFEI_SIM_BOARD: qemuSimBoard,
          PANDA_SIM_BOARD: lastBoardId,
        },
        pty: qemuPty,
        preRun: [
          (moduleInstance) => {
            const target = moduleInstance || qemuInstance;
            if (!target || !target.FS) {
              throw new Error("qemu module filesystem is unavailable");
            }
            qemuIpcOwner.instance = target;
            ensureDirectory(target.FS, "/mofei");
            ensureDirectory(target.FS, "/murphy-os");
            target.FS.writeFile(firmware.path, firmware.bytes);
            target.FS.writeFile(kernel.path, kernel.bytes);
            target.FS.writeFile(symbols.path, symbols.bytes);
            target.FS.writeFile(bootloader.path, bootloader.bytes);
            target.FS.writeFile(partitionTable.path, partitionTable.bytes);
            target.FS.writeFile(otaData.path, otaData.bytes);
            target.FS.writeFile(flashImage.path, flashImage.bytes);
            target.FS.writeFile(rom.path, rom.bytes);
            if (sdImage) {
              target.FS.writeFile(sdImage.path, sdImage.bytes);
              activeSdCard = {
                path: sdImage.path,
                storageKey: sdImage.storageKey,
                templateFingerprint: sdImage.templateFingerprint,
              };
            } else {
              activeSdCard = null;
            }
            if (typeof target.ENV === "object" && target.ENV) {
              target.ENV.MOFEI_ROM_BINARY = rom.path;
              target.ENV.MOFEI_FIRMWARE_ELF = kernel.path;
              target.ENV.MOFEI_FIRMWARE_SYMBOLS = symbols.path;
              target.ENV.MOFEI_SIM_BOARD = qemuSimBoard;
              target.ENV.PANDA_SIM_BOARD = lastBoardId;
            }
          },
        ],
        locateFile(path) {
          return locateQemuFile(path, manifest);
        },
        _mofeiWasmIpcSend(channel, flags, payloadPtr, payloadLen) {
          handleQemuIpc(qemuIpcOwner.instance, channel, flags, payloadPtr, payloadLen);
        },
        print(text) {
          log(String(text));
        },
        printErr(text) {
          emitError(String(text));
        },
      });
    }
    throw new Error(`qemu_wasm_start_failed: factory is not a function, got ${typeof factory}`);
  })();

  return qemuModulePromise;
}

// 只向真实来宾控制台发送一条有界命令；ACK 必须来自固件，宿主不合成执行结果。
function sendSerialLine(line) {
  if (!running) return "browser_serial_runtime_not_running";
  if (typeof line !== "string" || !line || /[\r\n\0]/.test(line)) return "browser_serial_line_invalid";
  const bytes = new TextEncoder().encode(line + "\n");
  if (bytes.byteLength > 513) return "browser_serial_line_invalid";
  qemuPty.pushInput(Array.from(bytes));
  return undefined;
}

function createBrowserQemuPty() {
  const stdin = [];
  const readableListeners = new Set();
  const signalListeners = new Set();
  let outputDecoder;
  let pendingOutput = "";
  let termios = {
    iflag: 0,
    oflag: 1,
    cflag: 191,
    lflag: 35387,
    cc: new Array(32).fill(0),
  };

  const notifyReadable = () => {
    for (const listener of readableListeners) {
      listener();
    }
  };

  return {
    get readable() {
      return stdin.length > 0;
    },
    get writable() {
      return true;
    },
    read(length) {
      if (!Number.isFinite(length) || length <= 0 || stdin.length === 0) {
        return [];
      }
      return stdin.splice(0, length);
    },
    write(bytes) {
      if (!Array.isArray(bytes) || bytes.length === 0) {
        return;
      }
      outputDecoder ??= new TextDecoder();
      pendingOutput += outputDecoder.decode(new Uint8Array(bytes), { stream: true });
      const end = pendingOutput.lastIndexOf("\n");
      if (end >= 0) {
        log(pendingOutput.slice(0, end + 1));
        pendingOutput = pendingOutput.slice(end + 1);
      }
    },
    flushOutput() {
      if (outputDecoder) pendingOutput += outputDecoder.decode();
      if (pendingOutput) log(pendingOutput);
      pendingOutput = "";
    },
    ioctl(name, value) {
      if (name === "TCGETS") {
        return {
          iflag: termios.iflag,
          oflag: termios.oflag,
          cflag: termios.cflag,
          lflag: termios.lflag,
          cc: [...termios.cc],
        };
      }
      if (name === "TCSETS") {
        termios = {
          iflag: value?.iflag ?? termios.iflag,
          oflag: value?.oflag ?? termios.oflag,
          cflag: value?.cflag ?? termios.cflag,
          lflag: value?.lflag ?? termios.lflag,
          cc: Array.isArray(value?.cc) ? [...value.cc] : [...termios.cc],
        };
        return 0;
      }
      if (name === "TIOCGWINSZ") {
        return [24, 80];
      }
      return 0;
    },
    onReadable(listener) {
      return subscribe(readableListeners, listener);
    },
    onSignal(listener) {
      return subscribe(signalListeners, listener);
    },
    pushInput(bytes) {
      if (!bytes || bytes.length === 0) {
        return;
      }
      stdin.push(...bytes);
      notifyReadable();
    },
    signal(name) {
      for (const listener of signalListeners) {
        listener(name);
      }
    },
  };
}

function subscribe(listeners, listener) {
  if (typeof listener !== "function") {
    return { dispose() {} };
  }
  listeners.add(listener);
  return {
    dispose() {
      listeners.delete(listener);
    },
  };
}

function startQemuMain(instance, firmwarePath, flashImagePath, sdImagePath, clockArgs) {
  if (!instance || typeof instance.callMain !== "function") {
    throw new Error("qemu module loaded without callMain");
  }
  if (flushQemuStderr) flushQemuStderr();
  flushQemuStderr = installQemuStderr(instance.FS);

  const args = [
    "-machine",
    "esp32s3",
    "-smp",
    "1",
    "-chardev",
    lastBoardId === "s37uc" ? "file,id=mofei,path=/dev/panda-uc8253c" : "null,id=mofei",
    "-display",
    "none",
    "-serial",
    "stdio",
    "-semihosting-config",
    "enable=on,target=native",
    "-L",
    "/mofei",
  ];
  if (lastBoardId === "s37uc") installUc8253cDevice(instance.FS, (channel, flags, bytes) => {
    if (channel === IPC_FRAMEBUFFER_CHANNEL) emitFramebuffer(flags, bytes, true);
    else if (channel === IPC_CONTROL_CHANNEL) postMessage({type:"peripheralControl",payload:Array.from(bytes)});
    else if (channel === 8) log(new TextDecoder().decode(bytes));
  });
  args.push(...clockArgs);
  args.push(...functionalClockArgs(runtimeManifest?.clockProfile));
  log(`[browser-qemu] clock profile=${runtimeManifest?.clockProfile ?? "default"} argv=${JSON.stringify(functionalClockArgs(runtimeManifest?.clockProfile))}`);
  args.push("-kernel", firmwarePath);
  if (flashImagePath) {
    args.push("-drive", `file=${flashImagePath},if=mtd,format=raw`);
  }
  if (sdImagePath) {
    args.push("-drive", `file=${sdImagePath},if=sd,format=raw`);
  }
  instance.callMain(args);
}

function installQemuStderr(fs) {
  const path = "/dev/panda-qemu-stderr";
  const pending = [];
  const decoder = new TextDecoder();
  const flush = () => {
    if (pending.length) {
      log(decoder.decode(new Uint8Array(pending)));
      pending.length = 0;
    }
  };
  fs.close(fs.getStream(2));
  if (fs.analyzePath(path).exists) fs.unlink(path);
  fs.createDevice("/dev", "panda-qemu-stderr", undefined, byte => {
    if (byte === null) {
      flush();
      return;
    }
    pending.push(byte);
    if (byte === 10) flush();
  });
  const stream = fs.open(path, "w");
  if (stream.fd !== 2) throw new Error("qemu stderr descriptor unavailable");
  return flush;
}

async function fetchFirmware(firmwareUrl) {
  if (!firmwareUrl) {
    throw new Error("browser qemu firmware artifact is missing");
  }

  const bytes = await fetchBinaryArtifact(firmwareUrl, "firmware artifact");
  return {
    path: "/murphy-os/panda_os.bin",
    bytes,
  };
}

async function fetchKernel(kernelUrl) {
  if (!kernelUrl) {
    throw new Error("browser qemu kernel artifact is missing");
  }

  const bytes = await fetchBinaryArtifact(kernelUrl, "kernel artifact");
  return {
    path: "/murphy-os/murphy_os-kernel.img",
    bytes,
  };
}

async function fetchSymbols(symbolsUrl) {
  if (!symbolsUrl) {
    throw new Error("browser qemu symbols artifact is missing");
  }

  const response = await fetch(symbolsUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`symbols artifact fetch failed: ${response.status}`);
  }

  const bytes = new TextEncoder().encode(await response.text());
  return {
    path: "/murphy-os/murphy_os-symbols.txt",
    bytes,
  };
}

async function fetchRom(romUrl) {
  if (!romUrl) {
    throw new Error("browser qemu ROM artifact is missing");
  }

  const bytes = await fetchBinaryArtifact(romUrl, "ROM artifact");
  return {
    path: "/mofei/esp32s3_rev0_rom.bin",
    bytes,
  };
}

async function fetchSdImage(sdImageUrl) {
  const artifactUrls = normalizeSdImageArtifactUrls(sdImageUrl);
  if (!artifactUrls) {
    return null;
  }

  const templateBytes = await sdStage("template_fetch", () => fetchSdTemplateBytes(artifactUrls));
  const expectedByteLength = runtimeManifest?.qemuSdRawBytes ?? templateBytes.byteLength;
  validateSdImageBytes(templateBytes, expectedByteLength);
  const templateFingerprint = fingerprintBytes(templateBytes);
  const storedRecord = await sdStage("stored_read", () => readStoredSdCardForTemplate(lastBoardId, artifactUrls));
  const stored = storedRecord?.value;
  if (stored) {
    // A changed template must not make the old complete backup unexportable.
    validateSdImageBytes(stored.bytes, stored.byteLength);
  }
  const templateConflict = Boolean(
    stored && (stored.templateFingerprint !== templateFingerprint || stored.byteLength !== templateBytes.byteLength),
  );
  const bytes = stored?.bytes ?? templateBytes;
  return {
    path: "/mofei/sdcard.img",
    bytes,
    storageKey: storedRecord?.storageKey ?? sdImageStorageKey(lastBoardId),
    templateArtifactIdentity: JSON.stringify(artifactUrls),
    templateFingerprint,
    storedTemplateFingerprint: stored?.templateFingerprint ?? null,
    persisted: Boolean(stored),
    templateConflict,
  };
}

async function fetchSdTemplateBytes(artifactUrls) {
  const artifactIdentity = sdTemplateCacheIdentity(artifactUrls);
  if (
    cachedSdTemplate &&
    cachedSdTemplate.artifactIdentity === artifactIdentity &&
    cachedSdTemplate.bytes instanceof Uint8Array
  ) {
    return cachedSdTemplate.bytes.slice();
  }
  const artifactBytes = await fetchSdImageArtifacts(artifactUrls, artifactIdentity);
  const decoded = await decodeSdImageArtifact(artifactUrls[0], artifactBytes);
  cachedSdTemplate = {
    artifactIdentity,
    bytes: decoded.slice(),
  };
  return decoded;
}

function sdTemplateCacheIdentity(artifactUrls) {
  const digests = runtimeManifest?.digests && typeof runtimeManifest.digests === "object"
    ? Object.entries(runtimeManifest.digests)
      .filter(([key]) => key.startsWith("runtime_qemu_sdImage"))
      .sort(([a], [b]) => a.localeCompare(b))
    : [];
  return JSON.stringify({ urls: artifactUrls, digests });
}

function sdTemplateCacheRequestUrl(url, artifactIdentity) {
  const base = typeof self !== "undefined" && self.location?.href ? self.location.href : "https://simulator.local/";
  const resolved = new URL(url, base);
  let hash = 0x811c9dc5;
  for (let i = 0; i < artifactIdentity.length; i += 1) {
    hash ^= artifactIdentity.charCodeAt(i) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  resolved.searchParams.set("sd-cache-key", hash.toString(16).padStart(8, "0"));
  return resolved.toString();
}

async function readCachedSdArtifactPart(cacheKeyUrl) {
  if (typeof self === "undefined" || !self.caches || typeof self.caches.open !== "function") {
    return null;
  }
  try {
    const cache = await self.caches.open(SD_TEMPLATE_CACHE_NAME);
    const matched = await cache.match(cacheKeyUrl);
    if (!matched || !matched.ok) return null;
    const buffer = await matched.arrayBuffer();
    return buffer.byteLength > 0 ? new Uint8Array(buffer) : null;
  } catch {
    return null;
  }
}

async function writeCachedSdArtifactPart(cacheKeyUrl, bytes) {
  if (typeof self === "undefined" || !self.caches || typeof self.caches.open !== "function") {
    return;
  }
  try {
    const cache = await self.caches.open(SD_TEMPLATE_CACHE_NAME);
    await cache.put(
      cacheKeyUrl,
      new Response(bytes.slice(), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      }),
    );
  } catch {
    // Cache API quota or private-mode restrictions are non-fatal; keep working from memory.
  }
}

function normalizeSdImageArtifactUrls(value) {
  const candidates = Array.isArray(value) ? value : [value];
  const urls = candidates.filter((entry) => typeof entry === "string" && entry.trim());
  return urls.length === candidates.length && urls.length > 0 ? urls : null;
}

function describeSdImageArtifact(value) {
  const urls = normalizeSdImageArtifactUrls(value);
  return urls ? (urls.length === 1 ? urls[0] : `${urls.length} compressed parts`) : "unavailable";
}

function sdImageStorageKey(boardId) {
  return `sdcard:${boardId}`;
}

function legacySdImageStorageKey(boardId, artifactUrls) {
  const artifactIdentity = artifactUrls.length === 1 ? artifactUrls[0] : JSON.stringify(artifactUrls);
  return `sdcard:${boardId}:${artifactIdentity}`;
}

async function readStoredSdCardForTemplate(boardId, artifactUrls) {
  const stableKey = sdImageStorageKey(boardId);
  const stable = await readStoredSdCard(stableKey);
  if (stable) {
    return { storageKey: stableKey, value: stable };
  }
  const legacyKey = legacySdImageStorageKey(boardId, artifactUrls);
  if (legacyKey === stableKey) {
    return null;
  }
  const legacy = await readStoredSdCard(legacyKey);
  return legacy ? { storageKey: stableKey, value: legacy } : null;
}

function emitProgress(scope, stage, percent = null, loadedBytes, totalBytes) {
  postMessage({
    type: "progress",
    payload: {
      scope,
      stage,
      percent: typeof percent === "number" && Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : null,
      ...(typeof loadedBytes === "number" ? { loadedBytes } : {}),
      ...(typeof totalBytes === "number" ? { totalBytes } : {}),
    },
  });
}

async function fetchSdImageArtifacts(urls, artifactIdentity = JSON.stringify(urls)) {
  const partLoaded = urls.map(() => 0);
  const partTotals = urls.map(() => 0);
  if (typeof emitProgress === "function") emitProgress("sd", "downloading", 0, 0, 0);
  const chunks = await Promise.all(
    urls.map(async (url, index) => {
      const cacheKeyUrl = sdTemplateCacheRequestUrl(url, artifactIdentity);
      const cached = await readCachedSdArtifactPart(cacheKeyUrl);
      if (cached) {
        partLoaded[index] = cached.byteLength;
        partTotals[index] = cached.byteLength;
        const loadedSum = partLoaded.reduce((acc, value) => acc + value, 0);
        const totalSum = partTotals.reduce((acc, value) => acc + value, 0);
        const pct = totalSum > 0 ? Math.min(70, (loadedSum / totalSum) * 70) : null;
        if (typeof emitProgress === "function") {
          emitProgress("sd", "downloading", pct, loadedSum, totalSum > 0 ? totalSum : undefined);
        }
        return cached;
      }
      const downloaded = await fetchBinaryArtifact(url, "SD image artifact", (loaded, total) => {
        partLoaded[index] = loaded;
        if (total > 0) partTotals[index] = total;
        const loadedSum = partLoaded.reduce((acc, value) => acc + value, 0);
        const totalSum = partTotals.reduce((acc, value) => acc + value, 0);
        const pct = totalSum > 0 ? Math.min(70, (loadedSum / totalSum) * 70) : null;
        if (typeof emitProgress === "function") {
          emitProgress("sd", "downloading", pct, loadedSum, totalSum > 0 ? totalSum : undefined);
        }
      });
      await writeCachedSdArtifactPart(cacheKeyUrl, downloaded);
      return downloaded;
    }),
  );
  const totalBytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const artifactBytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    artifactBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (typeof emitProgress === "function") emitProgress("sd", "downloading", 70, totalBytes, totalBytes);
  return artifactBytes;
}

async function decodeSdImageArtifact(url, bytes) {
  if (!isGzipArtifact(url, bytes)) {
    return bytes;
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("browser_sd_card_gzip_unsupported");
  }
  const limit=runtimeManifest?.qemuSdRawBytes || 256*1024*1024;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    let reader;
    try {
      const input = attempt === 0
        ? new Blob([bytes]).stream()
        : new ReadableStream({
          start(controller) {
            const chunkBytes = 1024 * 1024;
            for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
              controller.enqueue(bytes.subarray(offset, Math.min(offset + chunkBytes, bytes.byteLength)));
            }
            controller.close();
          },
        });
      const stream = input.pipeThrough(new DecompressionStream("gzip"));
      reader=stream.getReader();const chunks=[];let total=0;
      let lastReportAt = 0;
      if (typeof emitProgress === "function") emitProgress("sd", "decompressing", 72, 0, limit);
      while(true) {
        const {value,done}=await reader.read();if(done)break;
        total+=value.byteLength;
        if(total>limit){await reader.cancel();throw new Error("browser_sd_card_decoded_size_exceeded");}
        chunks.push(value);
        const now = Date.now();
        if (now - lastReportAt >= 180) {
          lastReportAt = now;
          const pct = 72 + Math.min(26, (total / limit) * 26);
          if (typeof emitProgress === "function") emitProgress("sd", "decompressing", pct, total, limit);
        }
      }
      if(runtimeManifest?.qemuSdRawBytes && total!==runtimeManifest.qemuSdRawBytes)throw new Error("browser_sd_card_decoded_size_mismatch");
      if (typeof emitProgress === "function") emitProgress("sd", "reading", 99, total, limit);
      const result=new Uint8Array(total);let offset=0;
      for(const chunk of chunks){result.set(chunk,offset);offset+=chunk.length;}
      return result;
    } catch (error) {
      lastError=error;
      if (error?.name !== "TypeError" || error.message !== "network error" || attempt !== 0) throw error;
    } finally {if (reader) reader.releaseLock();}
  }
  throw lastError;
}

function isGzipArtifact(url, bytes) {
  return String(url).endsWith(".gz") || (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b);
}

async function loadEditableSdCard(manifest, boardId) {
  if (!manifest || !manifest.qemuSdImage) {
    return null;
  }
  const artifactUrls = normalizeSdImageArtifactUrls(manifest.qemuSdImage);
  if (!artifactUrls) {
    return null;
  }
  const storageKey = sdImageStorageKey(boardId);
  if (editableSdCard && editableSdCard.storageKey === storageKey && editableSdCard.templateArtifactIdentity === JSON.stringify(artifactUrls) && editableSdCard.bytes instanceof Uint8Array) {
    return editableSdCard;
  }
  editableSdCard = await fetchSdImage(manifest.qemuSdImage);
  return editableSdCard;
}

async function fetchBootloader(bootloaderUrl) {
  if (!bootloaderUrl) {
    throw new Error("browser qemu bootloader artifact is missing");
  }

  return {
    path: "/murphy-os/bootloader.bin",
    bytes: await fetchBinaryArtifact(bootloaderUrl, "bootloader artifact"),
  };
}

async function fetchPartitionTable(partitionTableUrl) {
  if (!partitionTableUrl) {
    throw new Error("browser qemu partition table artifact is missing");
  }

  return {
    path: "/murphy-os/partition-table.bin",
    bytes: await fetchBinaryArtifact(partitionTableUrl, "partition table artifact"),
  };
}

async function fetchOtaData(otaDataUrl) {
  if (!otaDataUrl) {
    throw new Error("browser qemu OTA data artifact is missing");
  }

  return {
    path: "/murphy-os/ota_data_initial.bin",
    bytes: await fetchBinaryArtifact(otaDataUrl, "OTA data artifact"),
  };
}

async function fetchBinaryArtifact(url, label, onProgress) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`${label} fetch failed: ${response.status}`);
  }
  if (!onProgress || !response.body || typeof response.body.getReader !== "function") {
    const bytes = new Uint8Array(await response.arrayBuffer());
    onProgress?.(bytes.byteLength, bytes.byteLength);
    return bytes;
  }
  const contentLengthHeader = response.headers?.get?.("content-length");
  const totalBytes = contentLengthHeader ? Number(contentLengthHeader) : 0;
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastEmitAt = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      const now = Date.now();
      if (now - lastEmitAt >= 150) {
        lastEmitAt = now;
        onProgress(loaded, Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0);
      }
    }
  }
  onProgress(loaded, Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : loaded);
  const result = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function startSdCardPersistence() {
  stopSdCardPersistence();
  if (!activeSdCard) {
    return;
  }
  sdCardPersistTimer = setInterval(() => {
    void persistActiveSdCard("interval").catch(() => undefined);
  }, SD_CARD_PERSIST_INTERVAL_MS);
}

function stopSdCardPersistence() {
  if (sdCardPersistTimer !== null) {
    clearInterval(sdCardPersistTimer);
    sdCardPersistTimer = null;
  }
}

function persistActiveSdCard(reason) {
  sdCardPersistRequested = true;
  if (reason !== "interval" || sdCardPersistReason === "interval") sdCardPersistReason = reason;
  if (!sdCardPersistPromise) {
    sdCardPersistPromise = Promise.resolve().then(async () => {
      try {
        while (sdCardPersistRequested) {
          sdCardPersistRequested = false;
          const nextReason = sdCardPersistReason;
          sdCardPersistReason = "interval";
          await flushActiveSdCard(nextReason);
        }
      } finally {
        sdCardPersistPromise = null;
      }
    });
  }
  return sdCardPersistPromise;
}

async function flushActiveSdCard(reason) {
  if (!activeSdCard || !qemuInstance || !qemuInstance.FS) {
    return;
  }
  try {
    const bytes = qemuInstance.FS.readFile(activeSdCard.path);
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      return;
    }
    // The guest rarely writes the SD card; rewriting an unchanged 128 MiB image every interval
    // churns IndexedDB storage until the browser refuses writes. Skip identical images.
    if (editableSdCard?.persisted && editableSdCard.storageKey === activeSdCard.storageKey
        && sameBytes(editableSdCard.bytes, bytes)) {
      return;
    }
    await writeStoredSdCard(activeSdCard.storageKey, {
      bytes,
      byteLength: bytes.byteLength,
      templateFingerprint: activeSdCard.templateFingerprint,
      savedAt: Date.now(),
    });
    editableSdCard = {
      path: activeSdCard.path,
      storageKey: activeSdCard.storageKey,
      templateFingerprint: activeSdCard.templateFingerprint,
      storedTemplateFingerprint: activeSdCard.templateFingerprint,
      bytes,
      persisted: true,
      templateConflict: false,
    };
    if (reason !== "interval") {
      log(`[browser-qemu] persisted browser SD image reason=${reason} bytes=${bytes.byteLength}`);
    }
  } catch (error) {
    emitError(`[browser-qemu] failed to persist browser SD image: ${describeStorageError(error)}`);
    throw error;
  }
}

async function persistEditableSdCard(sdCard, reason) {
  if (!sdCard || !(sdCard.bytes instanceof Uint8Array)) {
    return;
  }
  await writeStoredSdCard(sdCard.storageKey, {
    bytes: sdCard.bytes,
    byteLength: sdCard.bytes.byteLength,
    templateFingerprint: sdCard.templateFingerprint,
    savedAt: Date.now(),
  });
  sdCard.persisted = true;
  if (reason !== "interval") {
    log(`[browser-qemu] persisted browser SD image reason=${reason} bytes=${sdCard.bytes.byteLength}`);
  }
}

async function withEditableSdCard(command, mutate, fn) {
  if (running) {
    throw new Error("browser_sd_card_busy_running");
  }
  if (!runtimeManifest || runtimeManifest.kind !== "wasm-worker") {
    throw new Error("browser_wasm_runtime_manifest_missing");
  }
  lastBoardId = command.boardId || lastBoardId;
  const sdCard = await loadEditableSdCard(runtimeManifest, lastBoardId);
  if (mutate && sdCard?.templateConflict) throw new Error("browser_sd_card_template_conflict");

  if (!sdCard) {
    throw new Error("browser_sd_card_image_missing");
  }
  if (!mutate) return sdStage("fat_edit", () => withFatFileSystem(sdCard.bytes, fn));
  const undo = new Map();
  try {
    if (command.type === "stageStudioPackage") invalidateFatFreeCount(sdCard.bytes, undo);
    const value = await sdStage("fat_edit", () => withFatFileSystem(sdCard.bytes, fn, undo));
    await sdStage("persist", () => persistEditableSdCard(sdCard, command.type));
    return value;
  } catch (error) {
    for (const [offset, bytes] of undo) sdCard.bytes.set(bytes, offset);
    throw error;
  }
}

// contract: a guest stopped mid-write leaves a stale FSInfo count; clearing it makes FatFs recount the real FAT.
function invalidateFatFreeCount(image, undo) {
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  if (view.getUint16(22, true) !== 0) return;
  const sectorSize = view.getUint16(11, true);
  const offset = view.getUint16(48, true) * sectorSize;
  if (!offset || view.getUint32(offset, true) !== 0x41615252 || view.getUint32(offset + 484, true) !== 0x61417272) return;
  undo.set(offset, image.slice(offset, offset + sectorSize));
  view.setUint32(offset + 488, 0xffffffff, true);
  view.setUint32(offset + 492, 0xffffffff, true);
}

async function stageStudioPackage(command) {
  try {
    const path = normalizeSdPath(command.path || "/");
    const name = path.slice(STUDIO_PACKAGE_DIRECTORY.length + 1);
    if (parentSdPath(path) !== STUDIO_PACKAGE_DIRECTORY || !STUDIO_PACKAGE_NAME.test(name)) {
      throw new Error("browser_sd_studio_package_path_invalid");
    }
    if (!(command.bytes instanceof Uint8Array)) throw new Error("browser_sd_file_bytes_missing");
    await withEditableSdCard(command, true, (ff) => {
      ensureFatDirectory(ff, STUDIO_PACKAGE_DIRECTORY);
      for (const entry of readFatDirectory(ff, STUDIO_PACKAGE_DIRECTORY)) {
        if (entry.kind === "file" && STUDIO_PACKAGE_NAME.test(entry.name)) removeFatPath(ff, entry.path, false);
      }
      writeFatFile(ff, path, command.bytes);
      return null;
    });
    result(command.requestId, true, "studio_package_staged");
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function resetSdImage(command) {
  try {
    stopSdCardPersistence();
    await sdCardPersistPromise?.catch(() => undefined);
    // contract: the discarded card is never flushed back, even when saving it is what failed.
    activeSdCard = null;
    await stopRuntime(command.requestId, false);
    const boardId = command.boardId || lastBoardId;
    const storageKeys = [sdImageStorageKey(boardId)];
    const artifactUrls = normalizeSdImageArtifactUrls(runtimeManifest?.qemuSdImage);
    if (artifactUrls) storageKeys.push(legacySdImageStorageKey(boardId, artifactUrls));
    for (const storageKey of storageKeys) {
      await sdStage("reset", () => deleteSdImage(openSdCardDb, SD_CARD_STORE_NAME, storageKey));
    }
    if (editableSdCard?.storageKey === storageKeys[0]) editableSdCard = null;
    result(command.requestId, true, "sd_image_reset");
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function listSdDirectory(command) {
  try {
    const path = normalizeSdPath(command.path || "/");
    const payload = await withEditableSdCard(command, false, (ff) => ({
      path,
      entries: readFatDirectory(ff, path),
    }));
    result(command.requestId, true, "sd_directory", undefined, payload);
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function readSdFile(command) {
  try {
    const path = normalizeSdPath(command.path || "/");
    const payload = await withEditableSdCard(command, false, (ff) => ({
      path,
      bytes: readFatFile(ff, path).buffer,
    }));
    result(command.requestId, true, "sd_file", undefined, payload);
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function writeSdFile(command) {
  try {
    const path = normalizeSdPath(command.path || "/");
    const bytes = command.bytes instanceof ArrayBuffer
      ? new Uint8Array(command.bytes)
      : command.bytes instanceof Uint8Array
        ? command.bytes
        : null;
    if (!bytes) {
      throw new Error("browser_sd_file_bytes_missing");
    }
    await withEditableSdCard(command, true, (ff) => {
      writeFatFile(ff, path, bytes, command.reserveBytes);
      return null;
    });
    result(command.requestId, true, "sd_file_written");
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function createSdDirectory(command) {
  try {
    const path = normalizeSdPath(command.path || "/");
    await withEditableSdCard(command, true, (ff) => {
      ensureFatDirectory(ff, path);
      return null;
    });
    result(command.requestId, true, "sd_directory_created");
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function deleteSdPath(command) {
  try {
    const path = normalizeSdPath(command.path || "/");
    await withEditableSdCard(command, true, (ff) => {
      removeFatPath(ff, path, Boolean(command.recursive));
      return null;
    });
    result(command.requestId, true, "sd_path_deleted");
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function exportSdImage(command) {
  try {
    if (running) {
      throw new Error("browser_sd_card_busy_running");
    }
    if (!runtimeManifest || runtimeManifest.kind !== "wasm-worker") {
      throw new Error("browser_wasm_runtime_manifest_missing");
    }
    lastBoardId = command.boardId || lastBoardId;
    const sdCard = await loadEditableSdCard(runtimeManifest, lastBoardId);
    if (!sdCard) {
      throw new Error("browser_sd_card_image_missing");
    }
    validateSdImageBytes(sdCard.bytes, sdCard.bytes.byteLength);
    const bytes = sdCard.bytes.slice().buffer;
    result(command.requestId, true, "sd_image_exported", undefined, {
      path: sdCard.path,
      byteLength: sdCard.bytes.byteLength,
      templateFingerprint: sdCard.templateFingerprint ?? null,
      storedTemplateFingerprint: sdCard.storedTemplateFingerprint ?? sdCard.templateFingerprint ?? null,
      templateConflict: Boolean(sdCard.templateConflict),
      bytes,
    });
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function importSdImage(command) {
  try {
    if (running) {
      throw new Error("browser_sd_card_busy_running");
    }
    if (!runtimeManifest || runtimeManifest.kind !== "wasm-worker") {
      throw new Error("browser_wasm_runtime_manifest_missing");
    }
    lastBoardId = command.boardId || lastBoardId;
    const bytes = command.bytes instanceof ArrayBuffer
      ? new Uint8Array(command.bytes)
      : command.bytes instanceof Uint8Array
        ? command.bytes
        : null;
    if (!bytes) {
      throw new Error("browser_sd_image_payload_missing");
    }
    const artifactUrls = normalizeSdImageArtifactUrls(runtimeManifest.qemuSdImage);
    if (!artifactUrls) {
      throw new Error("browser_sd_card_image_missing");
    }
    const templateBytes = await fetchSdTemplateBytes(artifactUrls);
    const expectedByteLength = runtimeManifest.qemuSdRawBytes ?? templateBytes.byteLength;
    validateSdImageBytes(templateBytes, expectedByteLength);
    validateSdImageBytes(bytes, expectedByteLength);
    await withFatFileSystem(bytes, () => null);
    const storageKey = sdImageStorageKey(lastBoardId);
    const templateFingerprint = fingerprintBytes(templateBytes);
    await writeStoredSdCard(storageKey, {
      bytes,
      byteLength: bytes.byteLength,
      templateFingerprint,
      savedAt: Date.now(),
    });
    editableSdCard = {
      path: "/mofei/sdcard.img",
      storageKey,
      templateArtifactIdentity: JSON.stringify(artifactUrls),
      templateFingerprint,
      storedTemplateFingerprint: templateFingerprint,
      bytes,
      persisted: true,
      templateConflict: false,
    };
    result(command.requestId, true, "sd_image_imported", undefined, {
      byteLength: bytes.byteLength,
      templateConflict: false,
    });
  } catch (error) {
    result(command.requestId, false, undefined, sdErrorMessage(error));
  }
}

async function withFatFileSystem(image, fn, undo) {
  const ff = await createFatFs({
    diskio: new RawSdImageDisk(image, undo),
    locateFile(path) {
      return path === "fatfs.wasm" ? fatFsWasmUrl : path;
    },
  });
  ff.sdClusterBytes = image[13] * (image[11] | (image[12] << 8));
  const fatfs = ff.malloc(FatFs.sizeof_FATFS);
  let mounted = false;
  try {
    checkFatResult(ff.f_mount(fatfs, "", 1), "mount");
    mounted = true;
    return fn(ff);
  } finally {
    if (mounted) {
      ff.f_unmount("");
    }
    ff.free(fatfs);
  }
}

class RawSdImageDisk {
  constructor(image, undo) {
    this.image = image;
    this.undo = undo;
    const sectorSize = image.length >= 13 ? image[11] | (image[12] << 8) : SD_CARD_SECTOR_SIZE_DEFAULT;
    this.sectorSize = sectorSize > 0 ? sectorSize : SD_CARD_SECTOR_SIZE_DEFAULT;
  }

  initialize() {
    return FatFs.RES_OK;
  }

  status() {
    return FatFs.RES_OK;
  }

  read(ff, _pdrv, buff, sector, count) {
    const offset = sector * this.sectorSize;
    const byteLength = count * this.sectorSize;
    if (offset < 0 || offset + byteLength > this.image.byteLength) {
      return FatFs.RES_PARERR;
    }
    ff.HEAPU8.set(this.image.subarray(offset, offset + byteLength), buff);
    return FatFs.RES_OK;
  }

  write(ff, _pdrv, buff, sector, count) {
    const offset = sector * this.sectorSize;
    const byteLength = count * this.sectorSize;
    if (offset < 0 || offset + byteLength > this.image.byteLength) {
      return FatFs.RES_PARERR;
    }
    if (this.undo) {
      for (let position = offset; position < offset + byteLength; position += this.sectorSize) {
        if (!this.undo.has(position)) this.undo.set(position, this.image.slice(position, position + this.sectorSize));
      }
    }
    this.image.set(ff.HEAPU8.subarray(buff, buff + byteLength), offset);
    return FatFs.RES_OK;
  }

  ioctl(ff, _pdrv, cmd, buff) {
    switch (cmd) {
      case FatFs.CTRL_SYNC:
        return FatFs.RES_OK;
      case FatFs.GET_SECTOR_COUNT:
        ff.setValue(buff, Math.floor(this.image.byteLength / this.sectorSize), "i32");
        return FatFs.RES_OK;
      case FatFs.GET_SECTOR_SIZE:
        ff.setValue(buff, this.sectorSize, "i16");
        return FatFs.RES_OK;
      case FatFs.GET_BLOCK_SIZE:
        ff.setValue(buff, 1, "i32");
        return FatFs.RES_OK;
      default:
        return FatFs.RES_PARERR;
    }
  }
}

function readFatDirectory(ff, path) {
  const dir = ff.malloc(FatFs.sizeof_DIR);
  const info = ff.malloc(FatFs.sizeof_FILINFO);
  const entries = [];
  try {
    checkFatResult(ff.f_opendir(dir, path), `opendir:${path}`);
    while (true) {
      checkFatResult(ff.f_readdir(dir, info), `readdir:${path}`);
      const name = ff.FILINFO_fname(info);
      if (!name) {
        break;
      }
      if (name === "." || name === "..") {
        continue;
      }
      const attr = ff.FILINFO_fattrib(info);
      const childPath = joinSdPath(path, name);
      entries.push({
        name,
        path: childPath,
        kind: attr & FatFs.AM_DIR ? "directory" : "file",
        size: ff.FILINFO_fsize(info),
        attributes: attr,
      });
    }
  } finally {
    ff.f_closedir(dir);
    ff.free(info);
    ff.free(dir);
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return entries;
}

function readFatFile(ff, path) {
  const info = statFatPath(ff, path);
  if (info.kind === "directory") {
    throw new Error(`browser_sd_path_is_directory:${path}`);
  }
  const file = ff.malloc(FatFs.sizeof_FIL);
  const readPtr = ff.malloc(4);
  const bufferPtr = ff.malloc(SD_CARD_FILE_CHUNK_BYTES);
  const out = new Uint8Array(info.size);
  let offset = 0;
  try {
    checkFatResult(ff.f_open(file, path, FatFs.FA_READ | FatFs.FA_OPEN_EXISTING), `open:${path}`);
    while (offset < out.length) {
      const wanted = Math.min(SD_CARD_FILE_CHUNK_BYTES, out.length - offset);
      checkFatResult(ff.f_read(file, bufferPtr, wanted, readPtr), `read:${path}`);
      const readBytes = ff.getValue(readPtr, "i32") >>> 0;
      if (readBytes === 0) {
        break;
      }
      out.set(ff.HEAPU8.subarray(bufferPtr, bufferPtr + readBytes), offset);
      offset += readBytes;
    }
    return offset === out.length ? out : out.slice(0, offset);
  } finally {
    ff.f_close(file);
    ff.free(bufferPtr);
    ff.free(readPtr);
    ff.free(file);
  }
}

function writeFatFile(ff, path, bytes, reserveBytes = 0) {
  if (path === "/") {
    throw new Error("browser_sd_root_is_not_file");
  }
  const parent = parentSdPath(path);
  ensureFatDirectory(ff, parent);
  assertFatSpace(ff, path, bytes.length, reserveBytes);
  const file = ff.malloc(FatFs.sizeof_FIL);
  const writtenPtr = ff.malloc(4);
  const bufferPtr = ff.malloc(SD_CARD_FILE_CHUNK_BYTES);
  try {
    checkFatResult(ff.f_open(file, path, FatFs.FA_WRITE | FatFs.FA_CREATE_ALWAYS), `open-write:${path}`);
    for (let offset = 0; offset < bytes.length; offset += SD_CARD_FILE_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, offset + SD_CARD_FILE_CHUNK_BYTES);
      ff.HEAPU8.set(chunk, bufferPtr);
      checkFatResult(ff.f_write(file, bufferPtr, chunk.length, writtenPtr), `write:${path}`);
      const written = ff.getValue(writtenPtr, "i32") >>> 0;
      if (written !== chunk.length) {
        throw new Error(`${SD_CARD_FULL}: ${path} short_write=${written}/${chunk.length}`);
      }
    }
    checkFatResult(ff.f_sync(file), `sync:${path}`);
  } finally {
    ff.f_close(file);
    ff.free(bufferPtr);
    ff.free(writtenPtr);
    ff.free(file);
  }
}

function fatFreeSpace(ff) {
  const clustersPtr = ff.malloc(4);
  const fatfsPtr = ff.malloc(4);
  try {
    checkFatResult(ff.f_getfree("", clustersPtr, fatfsPtr), "getfree");
    return (ff.getValue(clustersPtr, "i32") >>> 0) * ff.sdClusterBytes;
  } finally {
    ff.free(fatfsPtr);
    ff.free(clustersPtr);
  }
}

function assertFatSpace(ff, path, byteLength, reserveBytes) {
  const allocated = (size) => Math.ceil(size / ff.sdClusterBytes) * ff.sdClusterBytes;
  const existing = tryStatFatPath(ff, path);
  const available = Math.max(0, fatFreeSpace(ff) - reserveBytes + (existing?.kind === "file" ? allocated(existing.size) : 0));
  const needed = allocated(byteLength);
  if (needed > available) throw new Error(`${SD_CARD_FULL}: needed=${needed} available=${available}`);
}

function ensureFatDirectory(ff, path) {
  if (path === "/") {
    return;
  }
  let current = "";
  for (const part of path.split("/").filter(Boolean)) {
    current = `${current}/${part}`;
    const code = ff.f_mkdir(current);
    if (code === FatFs.FR_OK || code === FatFs.FR_EXIST) {
      continue;
    }
    const stat = tryStatFatPath(ff, current);
    if (stat && stat.kind === "directory") {
      continue;
    }
    checkFatResult(code, `mkdir:${current}`);
  }
}

function removeFatPath(ff, path, recursive) {
  if (path === "/") {
    throw new Error("browser_sd_cannot_delete_root");
  }
  const info = statFatPath(ff, path);
  if (info.kind === "directory" && recursive) {
    for (const entry of readFatDirectory(ff, path)) {
      removeFatPath(ff, entry.path, true);
    }
  }
  checkFatResult(ff.f_unlink(path), `unlink:${path}`);
}

function statFatPath(ff, path) {
  const info = tryStatFatPath(ff, path);
  if (!info) {
    throw new Error(`browser_sd_path_missing:${path}`);
  }
  return info;
}

function tryStatFatPath(ff, path) {
  const info = ff.malloc(FatFs.sizeof_FILINFO);
  try {
    const code = ff.f_stat(path, info);
    if (code === FatFs.FR_NO_FILE || code === FatFs.FR_NO_PATH) {
      return null;
    }
    checkFatResult(code, `stat:${path}`);
    const attr = ff.FILINFO_fattrib(info);
    return {
      kind: attr & FatFs.AM_DIR ? "directory" : "file",
      size: ff.FILINFO_fsize(info),
      attributes: attr,
    };
  } finally {
    ff.free(info);
  }
}

function checkFatResult(code, label) {
  if (code !== FatFs.FR_OK) {
    throw new Error(`browser_sd_fatfs_error:${label}:${code}`);
  }
  return true;
}

function normalizeSdPath(input) {
  const raw = String(input || "/").replaceAll("\\", "/").trim();
  const parts = raw.split("/").filter(Boolean);
  const normalized = [];
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("\0")) {
      throw new Error(`browser_sd_invalid_path:${input}`);
    }
    normalized.push(part);
  }
  return normalized.length > 0 ? `/${normalized.join("/")}` : "/";
}

function parentSdPath(path) {
  const index = path.lastIndexOf("/");
  if (index <= 0) {
    return "/";
  }
  return path.slice(0, index);
}

function joinSdPath(parent, name) {
  return parent === "/" ? `/${name}` : `${parent}/${name}`;
}

function sameBytes(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array) || left.byteLength !== right.byteLength) return false;
  if (left.byteOffset % 4 === 0 && right.byteOffset % 4 === 0 && left.byteLength % 4 === 0) {
    const a = new Uint32Array(left.buffer, left.byteOffset, left.byteLength / 4);
    const b = new Uint32Array(right.buffer, right.byteOffset, right.byteLength / 4);
    for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
    return true;
  }
  for (let index = 0; index < left.byteLength; index++) if (left[index] !== right[index]) return false;
  return true;
}

/** Browser storage failures are often DOMExceptions with an empty message; keep their name and cause. */
function describeStorageError(error) {
  if (!error || typeof error !== "object") return String(error);
  const name = "name" in error ? String(error.name) : "Error";
  const message = "message" in error && error.message ? String(error.message) : "(no message)";
  const cause = "cause" in error && error.cause ? ` cause=${describeStorageError(error.cause)}` : "";
  return `${name}: ${message}${cause}`;
}

/** Prefixes SD failures with the preparation stage so a generic browser error stays diagnosable. */
async function sdStage(stage, run) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(SD_CARD_FULL)) throw error;
    const wrapped = new Error(`browser_sd_${stage}_failed: ${describeStorageError(error)}`);
    wrapped.cause = error;
    throw wrapped;
  }
}

function sdErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function fingerprintBytes(bytes) {
  let hash = 0x811c9dc5;
  const mix = (value) => {
    hash ^= value & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  const length = bytes.byteLength >>> 0;
  mix(length & 0xff);
  mix((length >> 8) & 0xff);
  mix((length >> 16) & 0xff);
  mix((length >> 24) & 0xff);
  const sampleWindow = Math.min(65536, bytes.byteLength);
  for (let index = 0; index < sampleWindow; index += 1) {
    mix(bytes[index]);
  }
  const tailStart = Math.max(sampleWindow, bytes.byteLength - sampleWindow);
  for (let index = tailStart; index < bytes.byteLength; index += 1) {
    mix(bytes[index]);
  }
  return `${bytes.byteLength}:${hash.toString(16).padStart(8, "0")}`;
}

async function readStoredSdCard(storageKey) {
  return readSdImage(openSdCardDb, SD_CARD_STORE_NAME, storageKey);
}

async function writeStoredSdCard(storageKey, value) {
  return writeSdImage(openSdCardDb, SD_CARD_STORE_NAME, storageKey, value);
}

function openSdCardDb() {
  if (!self.indexedDB) {
    return Promise.reject(new Error("indexeddb unavailable"));
  }
  return new Promise((resolve, reject) => {
    const request = self.indexedDB.open(SD_CARD_DB_NAME, SD_CARD_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SD_CARD_STORE_NAME)) {
        db.createObjectStore(SD_CARD_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("indexeddb open failed"));
  });
}

function buildFlashImage({ bootloader, partitionTable, otaData, firmware }) {
  if (!bootloader.bytes.length || !partitionTable.bytes.length || !otaData.bytes.length || !firmware.bytes.length) {
    throw new Error("browser qemu flash image source artifact is empty");
  }
  if (firmware.bytes[0] !== 0xe9) {
    throw new Error("browser qemu firmware artifact is not an ESP image");
  }

  const layout = parseFlashLayout(partitionTable.bytes);
  const bootloaderBytes = patchBootloaderResetCopy(bootloader.bytes);
  const firmwareBytes = patchAdcCalibrationCopy(firmware.bytes);
  const bytes = new Uint8Array(FLASH_SIZE_BYTES);
  bytes.fill(0xff);
  const occupied = [];
  copyFlashSegment(bytes, occupied, BOOTLOADER_OFFSET, bootloaderBytes, "bootloader");
  copyFlashSegment(bytes, occupied, PARTITION_TABLE_OFFSET, partitionTable.bytes, "partition-table");
  copyFlashSegment(bytes, occupied, layout.bootApp0Offset, otaData.bytes, "ota_data_initial");
  copyFlashSegment(bytes, occupied, layout.appOffset, firmwareBytes, "firmware");
  return {
    path: "/murphy-os/flash.img",
    bytes,
  };
}

function patchBootloaderResetCopy(source) {
  const bytes = new Uint8Array(source);
  forEachEspImageSegment(bytes, (loadAddress, segmentOffset, segmentSize) => {
    if (loadAddress !== 0x403cb700) {
      return false;
    }
    const resetLoopSegmentOffset = 0x19e9;
    if (resetLoopSegmentOffset + 3 > segmentSize) {
      return false;
    }
    const patchOffset = segmentOffset + resetLoopSegmentOffset;
    if (bytes[patchOffset] === 0x06 && bytes[patchOffset + 1] === 0xff && bytes[patchOffset + 2] === 0xff) {
      bytes[patchOffset] = 0x1d;
      bytes[patchOffset + 1] = 0xf0;
      bytes[patchOffset + 2] = 0x00;
      log("[browser-qemu] patched bootloader reset loop for flash image");
    }
    return false;
  });
  return bytes;
}

function patchAdcCalibrationCopy(source) {
  const bytes = new Uint8Array(source);
  forEachEspImageSegment(bytes, (loadAddress, segmentOffset, segmentSize) => {
    if (loadAddress !== 0x42000020) {
      return false;
    }
    for (let index = 0; index + 4 <= segmentSize; index += 2) {
      const patchOffset = segmentOffset + index;
      if (
        bytes[patchOffset] === 0x36 &&
        bytes[patchOffset + 1] === 0xc1 &&
        bytes[patchOffset + 2] === 0x00 &&
        bytes[patchOffset + 3] === 0x7d
      ) {
        bytes[patchOffset] = 0x02;
        bytes[patchOffset + 1] = 0x0c;
        bytes[patchOffset + 2] = 0x1d;
        bytes[patchOffset + 3] = 0xf0;
        log("[browser-qemu] patched ADC calibration for flash image");
        return true;
      }
    }
    return false;
  });
  return bytes;
}

function forEachEspImageSegment(bytes, visitor) {
  if (bytes.length < 24 || bytes[0] !== 0xe9) {
    return;
  }
  const segments = bytes[1];
  let offset = 24;
  for (let segmentIndex = 0; segmentIndex < segments; segmentIndex += 1) {
    if (offset + 8 > bytes.length) {
      return;
    }
    const loadAddress = readLeU32(bytes, offset);
    const segmentSize = readLeU32(bytes, offset + 4);
    offset += 8;
    if (offset + segmentSize > bytes.length) {
      return;
    }
    if (visitor(loadAddress, offset, segmentSize)) {
      return;
    }
    offset += segmentSize;
  }
}

function parseFlashLayout(partitionTable) {
  let bootApp0Offset = null;
  let appOffset = null;
  let firstAppOffset = null;

  for (let offset = 0; offset + PARTITION_ENTRY_SIZE <= partitionTable.length; offset += PARTITION_ENTRY_SIZE) {
    const entry = partitionTable.subarray(offset, offset + PARTITION_ENTRY_SIZE);
    const magic = entry[0] | (entry[1] << 8);
    if (magic === PARTITION_END_MAGIC) {
      break;
    }
    if (magic !== PARTITION_MAGIC) {
      throw new Error(`invalid partition table magic ${entry[0].toString(16).padStart(2, "0")}${entry[1].toString(16).padStart(2, "0")}`);
    }

    const entryType = entry[2];
    const entrySubtype = entry[3];
    const partitionOffset = readLeU32(entry, 4);
    const label = partitionLabel(entry);

    if (entryType === 0x00) {
      if (firstAppOffset === null) {
        firstAppOffset = partitionOffset;
      }
      if (label === "app0" || entrySubtype === 0x10) {
        appOffset = partitionOffset;
      }
    } else if (label === "otadata" || (entryType === 0x01 && entrySubtype === 0x00)) {
      bootApp0Offset = partitionOffset;
    }
  }

  if (bootApp0Offset === null) {
    throw new Error("partition table has no otadata entry for ota_data_initial.bin");
  }
  if (appOffset === null && firstAppOffset === null) {
    throw new Error("partition table has no app entry for firmware.bin");
  }

  return {
    bootApp0Offset,
    appOffset: appOffset ?? firstAppOffset,
  };
}

function partitionLabel(entry) {
  const label = entry.subarray(12, 28);
  const end = label.indexOf(0);
  return new TextDecoder().decode(end >= 0 ? label.subarray(0, end) : label);
}

function readLeU32(bytes, offset) {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  ) >>> 0;
}

function copyFlashSegment(image, occupied, offset, data, name) {
  const end = offset + data.length;
  if (!Number.isSafeInteger(offset) || offset < 0 || end > image.length) {
    throw new Error(`${name} too large for flash offset 0x${offset.toString(16)}`);
  }
  for (const existing of occupied) {
    if (offset < existing.end && end > existing.offset) {
      throw new Error(
        `${name} at 0x${offset.toString(16)}..0x${end.toString(16)} overlaps ${existing.name} at 0x${existing.offset.toString(16)}..0x${existing.end.toString(16)}`,
      );
    }
  }
  image.set(data, offset);
  occupied.push({ offset, end, name });
}

function ensureDirectory(fs, path) {
  try {
    fs.mkdir(path);
  } catch (error) {
    if (!error || error.code !== "EEXIST") {
      throw error;
    }
  }
}

function handleQemuIpc(instance, channel, flags, payloadPtr, payloadLen) {
  if (
    channel === IPC_CONTROL_CHANNEL
    && (!Number.isInteger(payloadLen) || payloadLen < 0 || payloadLen > PERIPHERAL_CONTROL_MAX_PAYLOAD)
  ) {
    emitError(`[browser-qemu] dropped oversized peripheral control payload len=${payloadLen}`);
    return;
  }
  const bytes = readHeapBytes(instance, payloadPtr, payloadLen);
  if (bytes === null) {
    emitError(
      `[browser-qemu] dropped invalid IPC payload channel=${channel} ptr=${payloadPtr} len=${payloadLen}`,
    );
    return;
  }
  if (channel === IPC_FRAMEBUFFER_CHANNEL) {
    emitFramebuffer(flags, bytes);
    return;
  }
  if (channel === IPC_DEBUG_CHANNEL) {
    log(new TextDecoder().decode(bytes));
    return;
  }
  if (channel === IPC_CONTROL_CHANNEL) {
    postMessage({ type: "peripheralControl", payload: Array.from(bytes) });
  }
}

function readHeapBytes(instance, ptr, len) {
  if (!instance || !instance.HEAPU8 || !Number.isFinite(ptr) || !Number.isFinite(len) || len < 0) {
    return null;
  }
  const start = ptr >>> 0;
  const length = len >>> 0;
  const end = start + length;
  if (length === 0) {
    return new Uint8Array();
  }
  if (end < start || end > instance.HEAPU8.length) {
    return null;
  }
  return instance.HEAPU8.slice(start, end);
}

function framebufferProfile(boardId) {
  if (boardId === "s37uc") return { width: 416, height: 240, format: "mono1" };
  if (boardId === "m5papers3") return { width: 540, height: 960, format: "gray16" };
  if (boardId === "lilygo-t5s3-pro") return { width: 540, height: 960, format: "gray16" };
  if (boardId === "read-pico") return { width: 684, height: 1216, format: "gray16" };
  if (boardId === "eego-a4") return { width: 552, height: 768, format: "mono1" };
  if (boardId === "molink" || boardId === "x4pro") {
    return { width: 800, height: 480, format: "mono1" };
  }
  return { width: 800, height: 480, format: "mono1" };
}

function emitFramebuffer(flags, framebuffer, portraitUc = false) {
  const { width, height, format: boardFormat } = framebufferProfile(lastBoardId);
  const format = flags & FB_FLAG_GRAY16 ? "gray16" : boardFormat;
  const packedBytes = format === "gray16" ? Math.ceil(width / 2) * height : Math.ceil((width * height) / 8);
  const strideBytes = format === "gray16" ? Math.ceil(width / 2) * height : Math.ceil(width / 8) * height;
  const expectedBytes = packedBytes;
  const validLength = format === "mono1"
    ? framebuffer.length === packedBytes ||
      framebuffer.length === strideBytes ||
      (framebuffer.length === 259200 && strideBytes <= 259200)
    : framebuffer.length === expectedBytes;
  if (!validLength) {
    emitError(
      `[browser-qemu] dropped ${format} framebuffer payload len=${framebuffer.length}, expected=${expectedBytes}`,
    );
    return;
  }
  const sliceBytes = format === "mono1" && framebuffer.length === 259200 ? strideBytes : framebuffer.length;
  const frameBytes = framebuffer.length === sliceBytes ? framebuffer : framebuffer.subarray(0, sliceBytes);
  // 横向 SSD1677 已发布 800x480 行序像素；再次按 480x800 解交错会破坏行跨度。
  let rgba;
  if (format === "gray16") {
    rgba = gray16ToRgba(frameBytes, width, height);
  } else if (portraitUc) {
    rgba = uc8253cRgbaToWire(oneBitToRgba(frameBytes, 240, 416));
  } else {
    rgba = oneBitToRgba(frameBytes, width, height);
  }
  postMessage({
    type: "framebuffer",
    payload: {
      kind: flags & FB_FLAG_PARTIAL ? "partial" : "full",
      width,
      height,
      rgba_b64: bytesToBase64(rgba),
    },
  });
}

function gray16ToRgba(framebuffer, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  const stride = Math.ceil(width / 2);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const packed = framebuffer[y * stride + (x >> 1)] ?? 0;
      const level = (x & 1) === 0 ? packed >> 4 : packed & 0x0f;
      const value = 255 - level * 17;
      const idx = (y * width + x) * 4;
      rgba[idx] = value;
      rgba[idx + 1] = value;
      rgba[idx + 2] = value;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function oneBitToRgba(oneBitFramebuffer, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  const rowStride = Math.ceil(width / 8);
  const useRowStride = (width & 7) !== 0 && oneBitFramebuffer.length >= rowStride * height;
  if (useRowStride) {
    let pixel = 0;
    for (let y = 0; y < height; y++) {
      const rowOffset = y * rowStride;
      for (let x = 0; x < width; x++) {
        const byte = oneBitFramebuffer[rowOffset + (x >> 3)] ?? 0xff;
        const bit = 7 - (x & 7);
        const white = (byte >> bit) & 1;
        const value = white ? 255 : 16;
        const idx = pixel * 4;
        rgba[idx] = value;
        rgba[idx + 1] = value;
        rgba[idx + 2] = value;
        rgba[idx + 3] = 255;
        pixel++;
      }
    }
    return rgba;
  }
  const pixels = width * height;
  for (let pixel = 0; pixel < pixels; pixel++) {
    const byte = oneBitFramebuffer[pixel >> 3] ?? 0xff;
    const bit = 7 - (pixel & 7);
    const white = (byte >> bit) & 1;
    const value = white ? 255 : 16;
    const idx = pixel * 4;
    rgba[idx] = value;
    rgba[idx + 1] = value;
    rgba[idx + 2] = value;
    rgba[idx + 3] = 255;
  }
  return rgba;
}

function releaseButtons() {
  if (!qemuInstance) {
    return;
  }
  const fn = qemuInstance._mofei_wasm_release_buttons;
  if (typeof fn === "function") {
    fn();
  }
}

function injectButton(buttonId, pressed) {
  if (!qemuInstance) {
    return;
  }
  const fn = qemuInstance._mofei_wasm_inject_button;
  if (typeof fn === "function") {
    fn(buttonId >>> 0, pressed ? 1 : 0);
  }
}

function injectTouch(input) {
  if (!qemuInstance || !input || typeof input !== "object") {
    return;
  }
  const fn = qemuInstance._mofei_wasm_inject_touch;
  if (typeof fn === "function") {
    if (lastBoardId === "x4pro") {
      const swappedX = Math.round(input.y) >>> 0;
      const swappedY = Math.round(input.x) >>> 0;
      const fingerId = ((input.fingerId >>> 0) & 0x7f) | 0x80;
      fn(input.action >>> 0, swappedX, swappedY, fingerId);
      return;
    }
    if (lastBoardId === "eego-a4") {
      const scaledX = Math.min(539, Math.max(0, Math.round((input.x * 539) / 551))) >>> 0;
      const clampedY = Math.min(767, Math.max(0, Math.round(input.y))) >>> 0;
      fn(input.action >>> 0, scaledX, clampedY, 0);
      return;
    }
    fn(input.action >>> 0, Math.round(input.x) >>> 0, Math.round(input.y) >>> 0, input.fingerId >>> 0);
  }
}

function injectPeripheralControl(payload) {
  const validationError = validatePeripheralControlPayload(payload);
  if (validationError) return validationError;
  if (!running || !qemuInstance) return "not_running";
  const fn = qemuInstance._mofei_wasm_i2c_control;
  if (typeof fn !== "function") return "peripheral_control_unavailable";
  const bytes = Uint8Array.from(payload);
  const ptr = qemuInstance._malloc(bytes.length);
  if (!ptr) return "peripheral_control_allocation_failed";
  try {
    qemuInstance.HEAPU8.set(bytes, ptr);
    fn(ptr, bytes.length);
  } finally {
    qemuInstance._free(ptr);
  }
  return null;
}

function validatePeripheralControlPayload(payload) {
  if (!Array.isArray(payload)) return "peripheral_control_payload_invalid";
  if (payload.length < PERIPHERAL_CONTROL_MIN_PAYLOAD || payload.length > PERIPHERAL_CONTROL_MAX_PAYLOAD) {
    return "peripheral_control_length_invalid";
  }
  if (!payload.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 0xff)) {
    return "peripheral_control_byte_invalid";
  }
  return null;
}

function locateQemuFile(path, manifest) {
  if (path.endsWith(".wasm") && manifest.qemuWasm) {
    return manifest.qemuWasm;
  }
  if (path.endsWith(".worker.js") && manifest.qemuWorkerScript) {
    return manifest.qemuWorkerScript;
  }
  return new URL(path, absoluteUrl(manifest.qemuScript)).toString();
}

async function assertFetchOk(url, label) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`${label} fetch failed: ${response.status}`);
  }
}

function absoluteUrl(path) {
  return new URL(path, self.location.href).toString();
}

function cacheBustUrl(path) {
  const url = new URL(path);
  url.searchParams.set("browser-worker-import", "1");
  return url.toString();
}

function result(requestId, ok, status, error, data) {
  if (typeof requestId !== "number") {
    return;
  }
  if (ok) {
    const message = { type: "result", requestId, ok: true, status, data };
    if (data?.bytes instanceof ArrayBuffer) {
      postMessage(message, [data.bytes]);
    } else {
      postMessage(message);
    }
    return;
  }
  postMessage({ type: "result", requestId, ok: false, error: error || "browser_qemu_runtime_error" });
}

function log(payload) {
  postMessage({ type: "serialLog", payload });
}

function emitError(payload) {
  postMessage({ type: "simulatorError", payload });
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}
