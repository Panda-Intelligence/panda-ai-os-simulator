import type { SimulatorBoard, SimulatorBoardKey } from "./boards";
import type { SimulatorLocale } from "./i18n";

const KEY_LABELS_ZH_HANS: Readonly<Record<string, string>> = {
  enter: "确认",
  confirm: "确认",
  center: "确认",
  next: "下一项",
  esc: "返回",
  back: "返回",
  up: "上",
  down: "下",
  left: "左",
  right: "右",
  pageup: "上一页",
  pagedown: "下一页",
  power: "电源",
  pwr: "电源",
  sidekey: "侧键",
  sidekey1: "侧键 1",
  boot: "启动键",
  io48: "IO48",
  rst: "重置",
};

const KEY_LABELS_ZH_HANT: Readonly<Record<string, string>> = {
  enter: "確認",
  confirm: "確認",
  center: "確認",
  next: "下一項",
  esc: "返回",
  back: "返回",
  up: "上",
  down: "下",
  left: "左",
  right: "右",
  pageup: "上一頁",
  pagedown: "下一頁",
  power: "電源",
  pwr: "電源",
  sidekey: "側鍵",
  sidekey1: "側鍵 1",
  boot: "啟動鍵",
  io48: "IO48",
  rst: "重設",
};

export function boardSupportsTouch(board: Pick<SimulatorBoard, "qemu" | "capabilities">): boolean {
  if (board.qemu.touchType === "none") return false;
  if (Array.isArray(board.capabilities)) {
    return board.capabilities.includes("input.touch");
  }
  return true;
}

export function localizeHardwareKeyLabel(label: string, locale: SimulatorLocale): string {
  const normalized = label.trim().toLowerCase();
  if (locale === "zh-Hans") return KEY_LABELS_ZH_HANS[normalized] ?? label;
  if (locale === "zh-Hant") return KEY_LABELS_ZH_HANT[normalized] ?? label;
  return label;
}

function findKey(keyMap: readonly SimulatorBoardKey[], candidates: readonly string[]): SimulatorBoardKey | undefined {
  const accepted = new Set(candidates.map((item) => item.toLowerCase()));
  return keyMap.find(
    (key) =>
      accepted.has(key.label.trim().toLowerCase()) ||
      (key.aliases ?? []).some((alias) => accepted.has(alias.trim().toLowerCase())),
  );
}

export type BoardKeyboardBindings = {
  supportsTouch: boolean;
  upKey?: SimulatorBoardKey;
  downKey?: SimulatorBoardKey;
  leftKey?: SimulatorBoardKey;
  rightKey?: SimulatorBoardKey;
  confirmKey?: SimulatorBoardKey;
  backKey?: SimulatorBoardKey;
  hardwareKeys: readonly SimulatorBoardKey[];
};

export function resolveBoardKeyboardBindings(board: SimulatorBoard): BoardKeyboardBindings {
  const supportsTouch = boardSupportsTouch(board);
  const upKey = findKey(board.keyMap, ["up", "pageup"]);
  const downKey = findKey(board.keyMap, ["down", "pagedown"]);
  const leftKey = findKey(board.keyMap, ["left"]);
  const rightKey = findKey(board.keyMap, ["right"]);
  const confirmKey = findKey(board.keyMap, ["enter", "confirm", "center", "select", "sidekey1"]);
  const backKey = findKey(board.keyMap, ["esc", "back", "sidekey", "boot"]);
  return {
    supportsTouch,
    upKey,
    downKey,
    leftKey,
    rightKey,
    confirmKey,
    backKey,
    hardwareKeys: board.keyMap,
  };
}

export function formatBoardInputHints(board: SimulatorBoard, locale: SimulatorLocale): string {
  const bindings = resolveBoardKeyboardBindings(board);
  const parts: string[] = [];

  if (bindings.supportsTouch) {
    if (locale === "zh-Hans") parts.push("方向键滑动", "Space 点击");
    else if (locale === "zh-Hant") parts.push("方向鍵滑動", "Space 點擊");
    else parts.push("Arrows swipe", "Space tap");
  } else {
    if (locale === "zh-Hans") parts.push("仅按键（无触控）");
    else if (locale === "zh-Hant") parts.push("僅按鍵（無觸控）");
    else parts.push("Keys only (no touch)");

    if (bindings.upKey && bindings.downKey && bindings.leftKey && bindings.rightKey) {
      if (locale === "zh-Hans") parts.push("方向键导航");
      else if (locale === "zh-Hant") parts.push("方向鍵導航");
      else parts.push("Arrows nav");
    } else if (bindings.upKey && bindings.downKey) {
      if (locale === "zh-Hans") parts.push("上下键翻页");
      else if (locale === "zh-Hant") parts.push("上下鍵翻頁");
      else parts.push("Up/Down page");
    }
  }

  if (bindings.confirmKey) {
    const rawConfirm = bindings.confirmKey.label.trim().toLowerCase();
    const confirmLabel =
      locale === "en" && rawConfirm === "enter"
        ? "Confirm"
        : localizeHardwareKeyLabel(bindings.confirmKey.label, locale);
    parts.push(`Enter ${confirmLabel}`);
  }

  if (bindings.backKey) {
    const rawBack = bindings.backKey.label.trim().toLowerCase();
    const backLabel =
      locale === "en" && rawBack === "esc"
        ? "Back"
        : localizeHardwareKeyLabel(bindings.backKey.label, locale);
    parts.push(`Esc ${backLabel}`);
  }

  const keyCount = bindings.hardwareKeys.length;
  if (keyCount === 1) {
    const singleLabel = localizeHardwareKeyLabel(bindings.hardwareKeys[0].label, locale);
    if (locale === "zh-Hans") parts.push(`1 ${singleLabel}（1 个硬件键）`);
    else if (locale === "zh-Hant") parts.push(`1 ${singleLabel}（1 個硬體鍵）`);
    else parts.push(`1 ${singleLabel} (1 hardware key)`);
  } else if (keyCount > 1) {
    if (locale === "zh-Hans") parts.push(`1–${keyCount}（${keyCount} 个硬件键）`);
    else if (locale === "zh-Hant") parts.push(`1–${keyCount}（${keyCount} 個硬體鍵）`);
    else parts.push(`1–${keyCount} (${keyCount} hardware keys)`);
  }

  return parts.join(" · ");
}
