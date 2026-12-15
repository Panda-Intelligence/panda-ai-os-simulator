import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { gzipSync } from "node:zlib";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const boardsJson = JSON.parse(readFileSync(resolve(root, "boards.json"), "utf8"));
const indexHtml = readFileSync(resolve(root, "index.html"), "utf8");
const appCss = readFileSync(resolve(root, "src/App.css"), "utf8");

const hints = await import("../src/boardInputHints.ts");
const serialFilter = await import("../src/serialFilter.ts");
const display = await import("../src/simulatorDisplay.ts");
const i18n = await import("../src/i18n.ts");

test("dynamic footer input hints match every board's touchType, capabilities, and keyMap", () => {
  for (const board of boardsJson.boards) {
    const isTouch = board.qemu.touchType !== "none" && board.capabilities.includes("input.touch");
    assert.equal(hints.boardSupportsTouch(board), isTouch, `touch mismatch for ${board.id}`);

    for (const locale of ["en", "zh-Hans", "zh-Hant"]) {
      const text = hints.formatBoardInputHints(board, locale);
      if (!isTouch) {
        assert.doesNotMatch(text, /swipe|tap|滑动|点击|滑動|點擊/i, `${board.id} (${locale}) must not claim touch: ${text}`);
      } else {
        assert.match(text, /swipe|滑动|滑動/i, `${board.id} (${locale}) should advertise touch: ${text}`);
      }
      assert.ok(text.includes(String(board.keyMap.length)), `${board.id} (${locale}) should state key count ${board.keyMap.length}: ${text}`);
    }
  }

  const molink = boardsJson.boards.find((b) => b.id === "molink");
  const molinkEn = hints.formatBoardInputHints(molink, "en");
  assert.match(molinkEn, /no touch/i);
  assert.match(molinkEn, /1–6 \(6 hardware keys\)/);

  const papers3 = boardsJson.boards.find((b) => b.id === "m5papers3");
  const papers3En = hints.formatBoardInputHints(papers3, "en");
  assert.match(papers3En, /1 PWR \(1 hardware key\)/);
  assert.doesNotMatch(papers3En, /1\/2\/3/);

  const mofei = boardsJson.boards.find((b) => b.id === "mofei");
  const mofeiEn = hints.formatBoardInputHints(mofei, "en");
  assert.match(mofeiEn, /Enter Confirm · Esc Back/);
  assert.doesNotMatch(mofeiEn, /Enter Enter|Esc ESC/);
});

test("serial log filter hides noisy hardware traces by default and restores them when verbose is enabled", () => {
  const sample = [
    "[browser] simulator UI loaded",
    "[SSD1677] publish hook fb=3c86c340 result=2 bytes:",
    "  ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff ff",
    "  00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00",
    "",
    "[MOFEI-SIM] button_read id=6 released=1 depth=1 ptrs=3c8c9291,3c8c9290",
    "[MOFEI-SIM] button_ret ok=1 callinc=2 raw=8202c104 clean=4202c104 retreg=A10 value=1",
    "[SPI-CMD] #21 byte=0x22 ret=0x42085b9c",
    "[SPI-BUF] #20 ptr=0x3c8c92c4 len=1 ret=0x42085bbc",
    "[MURPHY] simulator publish retw @ 0x4241a832 -> inject+normal-retw",
    "[FT6336U] button 5 released (GPIO level=1)",
    "WARNING: symbol not found for address 0x42001234",
    "E2E:FONT_FALLBACK:codepoint=U+20BB7:px=32:same_size=0",
    "[DECODE-DIAG] pc=420acaf0 slot=0 opcode=55 name=call8 pc_next=420acaf3",
    "I (1024) panda_os: Home scene ready",
  ];

  const clean = serialFilter.filterSerialLogLines(sample, false);
  assert.deepEqual(clean.visibleLines, [
    "[browser] simulator UI loaded",
    "I (1024) panda_os: Home scene ready",
  ]);
  assert.equal(clean.hiddenCount, 12);

  const verbose = serialFilter.filterSerialLogLines(sample, true);
  assert.deepEqual(verbose.visibleLines, sample);
  assert.equal(verbose.hiddenCount, 0);
});

test("firmware labels replace internal tags with Panda AI OS version and clean profile labels", () => {
  const option = {
    id: "bundled:mofei:firmware-mofei.bin",
    boardId: "mofei",
    label: "firmware-mofei.bin · verified-existing-runtime",
    path: "http://127.0.0.1:54522/simulator-runtime/qemu/firmware-mofei.bin",
    bundled: true,
    sourceLabel: "verified-existing-runtime",
  };
  const enLabel = display.formatFirmwareOptionLabel(option, "en");
  assert.match(enLabel, /Panda AI OS v2\.5\.16/);
  assert.doesNotMatch(enLabel, /127\.0\.0|verified-existing-runtime/);

  const zhLabel = display.formatFirmwareOptionLabel(option, "zh-Hans");
  assert.match(zhLabel, /Panda AI OS v2\.5\.16 · 默认版/);
  assert.doesNotMatch(zhLabel, /verified-existing-runtime/);

  const latinOption = {
    ...option,
    path: "/simulator-runtime/qemu/panda-ai-os-latin-mofei-2.5.16.bin",
  };
  assert.equal(display.detectFirmwareProfile(latinOption), "latin");
  assert.match(display.formatFirmwareOptionLabel(latinOption, "en"), /Latin/);
});

test("RPC status strings map cleanly to human states and system SD entries are identified", () => {
  assert.equal(display.mapRpcStatusToTranslationKey("started"), "statusRunning");
  assert.equal(display.mapRpcStatusToTranslationKey("start_sim: started"), "statusRunning");
  assert.equal(display.mapRpcStatusToTranslationKey("stopped"), "statusStopped");
  assert.equal(display.mapRpcStatusToTranslationKey("stop_sim: stopped"), "statusStopped");

  assert.equal(display.isSystemSdEntry({ name: ".mofei", path: "/.mofei" }), true);
  assert.equal(display.isSystemSdEntry({ name: ".murphy", path: "/.murphy" }), true);
  assert.equal(display.isSystemSdEntry({ name: "murphy", path: "/murphy" }), true);
  assert.equal(display.isSystemSdEntry({ name: "fonts", path: "/fonts" }), true);
  assert.equal(display.isSystemSdEntry({ name: "Books", path: "/Books" }), false);
  assert.equal(display.isSystemSdEntry({ name: "novel.epub", path: "/Books/novel.epub" }), false);

  assert.equal(display.formatSdItemCount(2, 4, "en"), "2 items · 4 system hidden");
  assert.equal(display.formatSdItemCount(2, 4, "zh-Hans"), "2 项（已隐藏 4 个系统项）");
});

test("Simplified Chinese i18n covers reset, statuses, city, and SD sandbox", () => {
  assert.equal(i18n.simulatorT("zh-Hans", "hardwareKeyReset"), "重置");
  assert.equal(i18n.simulatorT("zh-Hans", "statusRunning"), "运行中");
  assert.equal(i18n.simulatorT("zh-Hans", "statusStopped"), "已停止");
  assert.equal(i18n.simulatorT("zh-Hans", "simulatedCityLondon"), "伦敦");
  assert.match(i18n.simulatorT("zh-Hans", "sdSandboxLabel"), /浏览器沙盒/);
  assert.equal(hints.localizeHardwareKeyLabel("Enter", "zh-Hans"), "确认");
  assert.equal(hints.localizeHardwareKeyLabel("ESC", "zh-Hans"), "返回");
});

test("favicon is branded and CSS never hides titlebar brand or collapses serial console in 1:1 mode", () => {
  assert.ok(existsSync(resolve(root, "public/favicon.svg")));
  assert.match(indexHtml, /href="\/favicon\.svg"/);
  assert.doesNotMatch(indexHtml, /vite\.svg/);
  assert.doesNotMatch(appCss, /\.ide-main--display-one-to-one\s+\.ide-bottom__console\s*\{\s*display:\s*none/i);
  assert.doesNotMatch(appCss, /\.ide-titlebar__name\s*\{\s*display:\s*none/i);
  assert.match(appCss, /\.panel-shell--papers3\s+\.panel-device-mark\s*\{[^}]*top:\s*2\.1%[^}]*bottom:\s*auto/s);
});

test("inspector board specs format cleanly for every board without repeating board name", () => {
  for (const board of boardsJson.boards) {
    for (const locale of ["en", "zh-Hans", "zh-Hant"]) {
      const specs = display.formatInspectorBoardSpecs(board, locale);
      assert.ok(specs.primary.includes(`${board.outputWidth}×${board.outputHeight}`), `${board.id} primary missing resolution`);
      assert.ok(specs.primary.includes(board.framebufferFormat), `${board.id} primary missing format`);
      assert.ok(specs.secondary.includes(String(board.keyMap.length)), `${board.id} secondary missing key count`);
      assert.doesNotMatch(specs.primary, /\.\.\./);
    }
  }
});

test("SD base template cache downloads once across board switches and returns isolated clones", async () => {
  const workerSource = readFileSync(resolve(root, "src/browserSimulatorRuntimeWorker.js"), "utf8");
  const publicWorkerSource = readFileSync(resolve(root, "public/simulator-runtime/browser-simulator-worker.js"), "utf8");
  assert.equal(workerSource, publicWorkerSource, "src and public runtime workers must stay identical");

  const file = ts.createSourceFile("worker.js", workerSource, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const fnNames = new Set([
    "fetchSdTemplateBytes",
    "sdTemplateCacheIdentity",
    "sdTemplateCacheRequestUrl",
    "readCachedSdArtifactPart",
    "writeCachedSdArtifactPart",
    "fetchSdImageArtifacts",
    "decodeSdImageArtifact",
    "isGzipArtifact",
  ]);
  const fns = file.statements.filter((node) => ts.isFunctionDeclaration(node) && fnNames.has(node.name?.text));
  assert.equal(fns.length, fnNames.size);

  const raw = Uint8Array.from({ length: 1024 }, (_, idx) => idx & 0xff);
  const packed = gzipSync(raw);
  let networkFetches = 0;

  const context = vm.createContext({
    Blob,
    Response,
    ReadableStream,
    DecompressionStream,
    Uint8Array,
    URL,
    Date,
    cachedSdTemplate: null,
    SD_TEMPLATE_CACHE_NAME: "test-cache",
    runtimeManifest: { qemuSdRawBytes: raw.length, digests: { runtime_qemu_sdImage_0: "abc123" } },
    async fetchBinaryArtifact() {
      networkFetches += 1;
      return packed;
    },
  });
  vm.runInContext(fns.map((node) => node.getText(file)).join("\n"), context);

  const first = await context.fetchSdTemplateBytes(["https://example.test/sdcard.img.gz.part00"]);
  assert.equal(networkFetches, 1);
  assert.deepEqual(Buffer.from(first), Buffer.from(raw));

  // Mutate first board's copy and confirm second board gets a clean clone without re-fetching.
  first[0] ^= 0xff;
  const second = await context.fetchSdTemplateBytes(["https://example.test/sdcard.img.gz.part00"]);
  assert.equal(networkFetches, 1, "second board switch must hit in-memory SD template cache");
  assert.equal(second[0], raw[0], "cached base SD template must not be mutated by per-board edits");
});

test("serial chunk normalizer strips CRLF and trailing newlines so guest logs stay single-spaced", () => {
  assert.deepEqual(serialFilter.normalizeSerialChunk("UIREFRESH activity=Dashboard mode=full\r\n"), [
    "UIREFRESH activity=Dashboard mode=full",
  ]);
  assert.deepEqual(serialFilter.normalizeSerialChunk("line1\r\nline2\r\n"), ["line1", "line2"]);
  assert.deepEqual(serialFilter.normalizeSerialChunk("[browser] simulator UI loaded"), [
    "[browser] simulator UI loaded",
  ]);
  assert.deepEqual(serialFilter.normalizeSerialChunk("\r\n"), []);
});

test("simulated location popover copy truthfully distinguishes location preset from guest UTC clock timezone", () => {
  const enNote = i18n.simulatorT("en", "simulatedLocationPresetNote");
  assert.match(enNote, /UTC/);
  assert.doesNotMatch(enNote, /used for guest weather and clock/i);
  const pane = readFileSync(resolve(root, "src/components/SimulatorDevicePane.tsx"), "utf8");
  assert.match(pane, /const sdLockedBySession = running \|\| startPending/);
});
