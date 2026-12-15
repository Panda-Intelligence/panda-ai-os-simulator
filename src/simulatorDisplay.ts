import type { SimulatorBoard } from "./boards";
import type { SimulatorFirmwareOption, SimulatorSdEntry } from "./simulatorBridgeTypes";
import type { SimulatorLocale, SimulatorTranslationKey } from "./i18n";

export const PANDA_AI_OS_VERSION = "2.5.16";

export type GuestOsProfile = "default" | "latin";

const INTERNAL_SOURCE_TAGS = new Set([
  "verified-existing-runtime",
  "standalone-web-assembly",
  "bundled",
  "local",
]);

const SYSTEM_SD_ROOT_NAMES = new Set([
  ".mofei",
  ".murphy",
  "mofei",
  "murphy",
  "fonts",
  "system volume information",
]);

export function detectFirmwareProfile(
  option: Pick<SimulatorFirmwareOption, "id" | "label" | "path" | "sourceLabel"> | null | undefined,
): GuestOsProfile {
  if (!option) return "default";
  const haystack = `${option.id} ${option.label} ${option.path} ${option.sourceLabel ?? ""}`.toLowerCase();
  return /\blatin\b|[-_]latin(?:[-_.]|$)/.test(haystack) ? "latin" : "default";
}

export function extractFirmwareVersion(
  option: Pick<SimulatorFirmwareOption, "label" | "path" | "sourceLabel"> | null | undefined,
): string {
  const fileName = option?.path ? option.path.split(/[\\/]/).pop() : undefined;
  const candidates = [option?.sourceLabel, option?.label, fileName].filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
  for (const candidate of candidates) {
    const match = candidate.match(/\bv?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)\b/);
    if (match) return `v${match[1]}`;
  }
  return `v${PANDA_AI_OS_VERSION}`;
}

export function formatFirmwareOptionLabel(
  option: SimulatorFirmwareOption,
  locale: SimulatorLocale,
  includeFilename = false,
): string {
  const version = extractFirmwareVersion(option);
  const profile = detectFirmwareProfile(option);
  const profileLabel =
    profile === "latin"
      ? locale === "zh-Hans"
        ? "拉丁版"
        : locale === "zh-Hant"
          ? "拉丁版"
          : "Latin"
      : locale === "zh-Hans"
        ? "默认版"
        : locale === "zh-Hant"
          ? "預設版"
          : "Default";
  const rawSource = option.sourceLabel?.trim();
  const customTag =
    rawSource && !INTERNAL_SOURCE_TAGS.has(rawSource.toLowerCase()) && !/^v?\d+\.\d+\.\d+/.test(rawSource)
      ? rawSource
      : null;
  const parts = [`Panda AI OS ${version}`, profileLabel];
  if (customTag) parts.push(customTag);
  if (includeFilename) {
    const fileName = option.path.split(/[\\/]/).pop();
    if (fileName) parts.push(fileName);
  }
  return parts.join(" · ");
}

export function mapRpcStatusToTranslationKey(rawStatus: string): SimulatorTranslationKey | null {
  const normalized = rawStatus.trim().toLowerCase();
  if (
    normalized === "started" ||
    normalized === "already_running" ||
    normalized === "start_sim: started" ||
    normalized === "start_sim: already_running" ||
    normalized === "reset_sim: started" ||
    normalized === "reset_sim: already_running"
  ) {
    return "statusRunning";
  }
  if (
    normalized === "stopped" ||
    normalized === "not_running" ||
    normalized === "stop_sim: stopped" ||
    normalized === "stop_sim: not_running"
  ) {
    return "statusStopped";
  }
  if (normalized === "starting" || normalized === "booting") {
    return "statusBooting";
  }
  if (normalized === "rebooting" || normalized === "reset_sim: rebooting") {
    return "statusResetRebooting";
  }
  if (normalized === "browser_wasm_runtime_unavailable") {
    return "statusRuntimeUnavailable";
  }
  return null;
}

export function isSystemSdEntry(entry: Pick<SimulatorSdEntry, "name" | "path">): boolean {
  const name = entry.name.trim();
  if (!name) return false;
  if (name.startsWith(".")) return true;
  const normalizedPath = entry.path.replace(/^\/+/, "").toLowerCase();
  if (!normalizedPath.includes("/") && SYSTEM_SD_ROOT_NAMES.has(normalizedPath)) {
    return true;
  }
  return false;
}

export function formatSdItemCount(
  visibleCount: number,
  hiddenSystemCount: number,
  locale: SimulatorLocale,
): string {
  if (locale === "zh-Hans") {
    return hiddenSystemCount > 0
      ? `${visibleCount} 项（已隐藏 ${hiddenSystemCount} 个系统项）`
      : `${visibleCount} 项`;
  }
  if (locale === "zh-Hant") {
    return hiddenSystemCount > 0
      ? `${visibleCount} 項（已隱藏 ${hiddenSystemCount} 個系統項）`
      : `${visibleCount} 項`;
  }
  const base = visibleCount === 1 ? "1 item" : `${visibleCount} items`;
  return hiddenSystemCount > 0 ? `${base} · ${hiddenSystemCount} system hidden` : base;
}

export type InspectorBoardSpecs = {
  primary: string;
  secondary: string;
};

export function formatInspectorBoardSpecs(
  board: Pick<SimulatorBoard, "outputWidth" | "outputHeight" | "framebufferFormat" | "qemu" | "keyMap" | "capabilities">,
  locale: SimulatorLocale,
): InspectorBoardSpecs {
  const isTouch =
    board.qemu.touchType !== "none" &&
    (!Array.isArray(board.capabilities) || board.capabilities.includes("input.touch"));
  const primary = `${board.outputWidth}×${board.outputHeight} · ${board.framebufferFormat} · ${board.qemu.displayType}`;
  const keyCount = board.keyMap.length;
  if (locale === "zh-Hans") {
    const touch = isTouch ? `触控: ${board.qemu.touchType}` : "仅按键";
    return { primary, secondary: `${touch} · ${keyCount} 个硬件键` };
  }
  if (locale === "zh-Hant") {
    const touch = isTouch ? `觸控: ${board.qemu.touchType}` : "僅按鍵";
    return { primary, secondary: `${touch} · ${keyCount} 個硬體鍵` };
  }
  const touch = isTouch ? `Touch: ${board.qemu.touchType}` : "Keys only";
  const keys = keyCount === 1 ? "1 key" : `${keyCount} keys`;
  return { primary, secondary: `${touch} · ${keys}` };
}
