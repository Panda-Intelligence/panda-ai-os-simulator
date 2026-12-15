import { createSimulatedLocation } from "../simulatorLocation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PanelCanvas } from "./PanelCanvas";
import {
  BROWSER_SIMULATOR_RUNTIME_UNAVAILABLE,
  browserSimulatorHostBridge,
  resolveDefaultSimulatorHostBridge,
  type SimulatorFirmwareOption,
  type SimulatorHostBridge,
  type SimulatorProgressEvent,
  type SimulatorSdEntry,
} from "../simulatorBridge";
import {
  DEFAULT_SIMULATOR_BOARD_ID,
  getSimulatorBoard,
  SIMULATOR_BOARDS,
  shortSimulatorBoardName,
  summarizeSimulatorBoard,
} from "../boards";
import {
  boardSupportsTouch,
  formatBoardInputHints,
  localizeHardwareKeyLabel,
  resolveBoardKeyboardBindings,
} from "../boardInputHints";
import {
  resolveInitialSimulatorLocale,
  saveSimulatorLocalePreference,
  simulatorT,
  SimulatorLocale,
  SimulatorTranslationKey,
  SUPPORTED_SIMULATOR_LOCALES,
} from "../i18n";
import { filterSerialLogLines, normalizeSerialChunk } from "../serialFilter";
import {
  detectFirmwareProfile,
  formatFirmwareOptionLabel,
  formatInspectorBoardSpecs,
  formatSdItemCount,
  isSystemSdEntry,
  mapRpcStatusToTranslationKey,
} from "../simulatorDisplay";
import { parseThemePreference, type ThemePreference } from "../theme";

const MAX_LOG_LINES = 1000;
const STICKY_LOG_PREFIXES = ["[QEMU-SIM]", "[QEMU-DBG] ELF load result:", "[BOOT-FRAME]"];
const BUTTON_CLICK_HOLD_MS = 250;
const BUTTON_CLICK_SETTLE_MS = 50;

const formatByteSize = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`;
};

type PanelDisplayMode = "fit" | "1x" | "2x";

type StatusState =
  | { kind: "message"; text: string; raw?: string }
  | { kind: "translation"; key: SimulatorTranslationKey; raw?: string };

type SdBusyState = "idle" | "refresh" | "write" | "read" | "delete" | "backup" | "restore";

type SimulatorDevicePaneProps = {
  hostBridge?: SimulatorHostBridge | Promise<SimulatorHostBridge>;
  themePreference?: ThemePreference;
  onThemePreferenceChange?: (preference: ThemePreference) => void;
};

export function SimulatorDevicePane({
  hostBridge: hostBridgeOverride,
  themePreference = "system",
  onThemePreferenceChange,
}: SimulatorDevicePaneProps = {}) {
  const [resolvedHostBridge, setResolvedHostBridge] = useState<SimulatorHostBridge>(browserSimulatorHostBridge);
  const [running, setRunning] = useState(false);
  const [startPending, setStartPending] = useState(false);
  const [hasRenderedFrame, setHasRenderedFrame] = useState(false);
  const [bootProgress, setBootProgress] = useState<SimulatorProgressEvent | null>(null);
  const [bootElapsedSeconds, setBootElapsedSeconds] = useState(0);
  const [sdProgress, setSdProgress] = useState<SimulatorProgressEvent | null>(null);
  const [locale, setLocale] = useState<SimulatorLocale>(() => resolveInitialSimulatorLocale());
  const [boardId, setBoardId] = useState<string>(DEFAULT_SIMULATOR_BOARD_ID);
  const selectedBoardId = boardId;
  const setSelectedBoardId = setBoardId;
  const board = getSimulatorBoard(boardId);
  const [status, setStatus] = useState<StatusState>({ kind: "translation", key: "statusIdle" });
  const [error, setError] = useState<string | null>(null);
  const [sdRoot, setSdRoot] = useState("");
  const [logLines, setLogLines] = useState<string[]>([]);
  const [verboseSerial, setVerboseSerial] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [panelOpen, setPanelOpen] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [locationPopoverOpen, setLocationPopoverOpen] = useState(false);
  const [mobileLocationOpen, setMobileLocationOpen] = useState(false);
  const [isPanningStage, setIsPanningStage] = useState(false);
  const [panelDisplayMode, setPanelDisplayMode] = useState<PanelDisplayMode>("fit");
  const [firmwareName, setFirmwareName] = useState<string | null>(null);
  const [firmwareOptions, setFirmwareOptions] = useState<SimulatorFirmwareOption[]>([]);
  const [selectedFirmwarePath, setSelectedFirmwarePath] = useState("");
  const [sdDropActive, setSdDropActive] = useState(false);
  const [sdPath, setSdPath] = useState("/");
  const [sdEntries, setSdEntries] = useState<SimulatorSdEntry[]>([]);
  const [sdLoadedOnce, setSdLoadedOnce] = useState(false);
  const [sdBusy, setSdBusy] = useState<SdBusyState>("idle");
  const [sdMessage, setSdMessage] = useState("");
  const [showSystemSdFiles, setShowSystemSdFiles] = useState(false);
  const [pendingDeleteSdEntry, setPendingDeleteSdEntry] = useState<SimulatorSdEntry | null>(null);
  const [pendingSdImage, setPendingSdImage] = useState<File | null>(null);
  const [newFolderName, setNewFolderName] = useState("");
  const deviceStageRef = useRef<HTMLDivElement | null>(null);
  const stagePanRef = useRef<{ pointerId: number; startX: number; startY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const locationControlRef = useRef<HTMLDivElement | null>(null);
  const serialConsoleRef = useRef<HTMLDivElement | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const sdImageInputRef = useRef<HTMLInputElement | null>(null);
  const firmwarePathRef = useRef("");
  const bootTokenRef = useRef(0);
  const boardSwitchTokenRef = useRef(0);
  const buttonClickTailRef = useRef<Promise<void>>(Promise.resolve());
  const pressedPointerButtonsRef = useRef<Set<number>>(new Set());
  const t = useCallback((key: SimulatorTranslationKey) => simulatorT(locale, key), [locale]);
  const isBooting = startPending || (running && !hasRenderedFrame);
  const sdLockedBySession = running || startPending;

  const effectiveStatus: StatusState = startPending
    ? { kind: "translation", key: "statusBooting", raw: "booting" }
    : status;
  const statusText = effectiveStatus.kind === "message" ? effectiveStatus.text : t(effectiveStatus.key);
  const statusLabel =
    effectiveStatus.kind === "translation" && effectiveStatus.key === "statusRuntimeUnavailable"
      ? t("statusRuntimeUnavailable")
      : statusText;

  const hostBridge = resolvedHostBridge;
  const sdImportOwner = useRef({ boardId: board.id, hostBridge, running, startPending });
  if (
    sdImportOwner.current.boardId !== board.id ||
    sdImportOwner.current.hostBridge !== hostBridge ||
    sdImportOwner.current.running !== running ||
    sdImportOwner.current.startPending !== startPending
  ) {
    sdImportOwner.current = { boardId: board.id, hostBridge, running, startPending };
  }
  const sdImportPending = useRef(false);
  const browserSdAvailable = sdRoot.includes("Browser sandbox");
  const browserSdTransferAvailable =
    browserSdAvailable &&
    typeof hostBridge.exportSdImage === "function" &&
    typeof hostBridge.importSdImage === "function";
  const firmwareCatalogAvailable = typeof hostBridge.listFirmwareOptions === "function";
  const matchingFirmware = useMemo(
    () => firmwareOptions.filter((option) => option.boardId === board.id),
    [board.id, firmwareOptions],
  );
  const selectedFirmwareOption = useMemo(
    () => matchingFirmware.find((option) => option.path === selectedFirmwarePath) ?? matchingFirmware[0] ?? null,
    [matchingFirmware, selectedFirmwarePath],
  );
  const activeGuestProfile = detectFirmwareProfile(selectedFirmwareOption);
  const selectedFirmwareDisplay = selectedFirmwareOption
    ? formatFirmwareOptionLabel(selectedFirmwareOption, locale, matchingFirmware.length > 1)
    : firmwareName ?? t("firmwareQuickLaunch");
  const launchAvailable =
    !firmwareCatalogAvailable || matchingFirmware.some((option) => option.path === selectedFirmwarePath);
  const panelDisplayScale = panelDisplayMode === "1x" ? 1 : panelDisplayMode === "2x" ? 2 : 0;
  const deviceStageClassName = [
    "ide-device-stage",
    panelDisplayScale > 0 ? "ide-device-stage--scroll-scale" : "",
    panelDisplayScale > 0 && !running ? "ide-device-stage--pannable" : "",
    isPanningStage ? "ide-device-stage--panning" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const filteredSerial = useMemo(
    () => filterSerialLogLines(logLines, verboseSerial),
    [logLines, verboseSerial],
  );

  const visibleSdEntries = useMemo(
    () => (showSystemSdFiles ? sdEntries : sdEntries.filter((entry) => !isSystemSdEntry(entry))),
    [sdEntries, showSystemSdFiles],
  );
  const hiddenSystemSdCount = sdEntries.length - visibleSdEntries.length;

  const inputHintsText = useMemo(() => formatBoardInputHints(board, locale), [board, locale]);
  const inspectorSpecs = useMemo(() => formatInspectorBoardSpecs(board, locale), [board, locale]);
  const sdDisplayRoot = browserSdAvailable ? t("sdSandboxLabel") : sdRoot || t("statusSdResolving");

  const recenterStage = useCallback(() => {
    const stage = deviceStageRef.current;
    if (!stage) return;
    stage.scrollLeft = Math.max(0, Math.round((stage.scrollWidth - stage.clientWidth) / 2));
    stage.scrollTop = Math.max(0, Math.round((stage.scrollHeight - stage.clientHeight) / 2));
  }, []);

  useEffect(() => {
    if (panelDisplayScale === 0) return;
    const rafId = window.requestAnimationFrame(() => {
      recenterStage();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [board.id, panelDisplayScale, recenterStage]);

  useEffect(() => {
    if (!locationPopoverOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (locationControlRef.current && !locationControlRef.current.contains(event.target as Node)) {
        setLocationPopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLocationPopoverOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [locationPopoverOpen]);

  const applyRpcStatus = useCallback((rpcMethod: string, res: string) => {
    const mapped = mapRpcStatusToTranslationKey(res) ?? mapRpcStatusToTranslationKey(`${rpcMethod}: ${res}`);
    if (mapped) {
      setStatus({ kind: "translation", key: mapped, raw: `${rpcMethod}: ${res}` });
    } else {
      setStatus({ kind: "message", text: res, raw: `${rpcMethod}: ${res}` });
    }
  }, []);

  useEffect(() => {
    setPendingSdImage(null);
    setPendingDeleteSdEntry(null);
    if (sdImageInputRef.current) sdImageInputRef.current.value = "";
    return () => {
      sdImportOwner.current = { ...sdImportOwner.current };
    };
  }, [board.id, hostBridge, running, startPending]);

  useEffect(() => {
    if (!isBooting) {
      setBootElapsedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setBootElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => window.clearInterval(timer);
  }, [isBooting]);

  useEffect(() => {
    const update = (event: Event) => {
      const detail = (
        event as CustomEvent<{ board?: string; running?: boolean; error?: string; message?: string }>
      ).detail;
      if (detail.board) setBoardId(detail.board);
      if (typeof detail.running === "boolean") {
        setRunning(detail.running);
        if (!detail.running) {
          setHasRenderedFrame(false);
          setBootProgress(null);
        }
      }
      setError(detail.error ?? null);
      if (detail.message) {
        const mapped = mapRpcStatusToTranslationKey(detail.message);
        setStatus(
          mapped
            ? { kind: "translation", key: mapped, raw: detail.message }
            : { kind: "message", text: detail.message, raw: detail.message },
        );
      }
    };
    window.addEventListener("pos-dev-state", update);
    return () => window.removeEventListener("pos-dev-state", update);
  }, []);

  useEffect(() => {
    let mounted = true;
    Promise.resolve(hostBridgeOverride ?? resolveDefaultSimulatorHostBridge())
      .then((bridge) => {
        if (mounted) {
          setResolvedHostBridge(bridge);
        }
      })
      .catch(() => {
        if (mounted) {
          setResolvedHostBridge(browserSimulatorHostBridge);
          setStatus({ kind: "translation", key: "statusRuntimeUnavailable" });
        }
      });
    return () => {
      mounted = false;
    };
  }, [hostBridgeOverride]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    let serialUnlisten: (() => void) | null = null;
    let errorUnlisten: (() => void) | null = null;
    let progressUnlisten: (() => void) | null = null;
    let disposed = false;

    (async () => {
      try {
        const nextSerialUnlisten = await hostBridge.subscribeSerialLog((payload) => {
          const incoming = normalizeSerialChunk(payload);
          if (incoming.length === 0) return;
          setLogLines((prev) => {
            const next = [...prev, ...incoming];
            if (next.length > MAX_LOG_LINES) {
              const sticky = next.filter((line) => STICKY_LOG_PREFIXES.some((prefix) => line.startsWith(prefix)));
              const tail = next.slice(next.length - MAX_LOG_LINES);
              return [...sticky.filter((line) => !tail.includes(line)), ...tail];
            }
            return next;
          });
        });
        const nextErrorUnlisten = await hostBridge.subscribeSimulatorError((payload) => {
          setError(payload);
          if (payload.startsWith("browser_wasm_worker_fatal:")) {
            setRunning(false);
            setHasRenderedFrame(false);
            setBootProgress(null);
            setStatus({ kind: "translation", key: "statusStartError" });
          }
        });
        const nextProgressUnlisten =
          typeof hostBridge.subscribeProgress === "function"
            ? await hostBridge.subscribeProgress((progress) => {
                if (progress.scope === "sd") {
                  setSdProgress(progress);
                } else if (progress.scope === "boot") {
                  setBootProgress(progress);
                }
              })
            : null;
        if (disposed) {
          nextSerialUnlisten();
          nextErrorUnlisten();
          nextProgressUnlisten?.();
          return;
        }
        serialUnlisten = nextSerialUnlisten;
        errorUnlisten = nextErrorUnlisten;
        progressUnlisten = nextProgressUnlisten;
      } catch {
        serialUnlisten = null;
        errorUnlisten = null;
        progressUnlisten = null;
      }
    })();

    return () => {
      disposed = true;
      if (serialUnlisten) serialUnlisten();
      if (errorUnlisten) errorUnlisten();
      if (progressUnlisten) progressUnlisten();
    };
  }, [hostBridge]);

  useEffect(() => {
    let cancelled = false;
    if (!hostBridge.listFirmwareOptions) {
      setFirmwareOptions([]);
      setSelectedFirmwarePath("");
      return () => {
        cancelled = true;
      };
    }
    setFirmwareOptions([]);
    setSelectedFirmwarePath("");
    void hostBridge
      .listFirmwareOptions(board.id)
      .then((options) => {
        if (cancelled) return;
        options = options.filter((option) => option.boardId === board.id);
        setFirmwareOptions(options);
        setStatus((current) =>
          options.length === 0
            ? { kind: "translation", key: "statusRuntimeUnavailable" }
            : current.kind === "translation" && current.key === "statusRuntimeUnavailable"
              ? { kind: "translation", key: "statusIdle" }
              : current,
        );
        setSelectedFirmwarePath((current) =>
          options.some((option) => option.path === current) ? current : (options[0]?.path ?? ""),
        );
      })
      .catch(() => {
        if (!cancelled) {
          setFirmwareOptions([]);
          setSelectedFirmwarePath("");
          setStatus({ kind: "translation", key: "statusRuntimeUnavailable" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [board.id, hostBridge]);

  useEffect(() => {
    void hostBridge
      .readSdRootPath()
      .then((path) => {
        setSdRoot(path);
      })
      .catch(() => {
        setSdRoot("");
      });
  }, [hostBridge]);

  const normalizeSdChildPath = (basePath: string, leaf: string) => {
    const cleanLeaf = leaf
      .split("/")
      .filter((part) => part && part !== "." && part !== "..")
      .join("/");
    return basePath === "/" ? `/${cleanLeaf}` : `${basePath}/${cleanLeaf}`;
  };

  const refreshSdDirectory = useCallback(
    async (path: string) => {
      setSdBusy("refresh");
      setSdMessage("");
      setPendingDeleteSdEntry(null);
      try {
        const directory = await hostBridge.listSdDirectory(board.id, path);
        setSdPath(directory.path);
        setSdEntries(directory.entries);
        setSdLoadedOnce(true);
      } catch (e) {
        const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
        setSdMessage(msg);
      } finally {
        setSdBusy("idle");
        setSdProgress(null);
      }
    },
    [board.id, hostBridge],
  );

  useEffect(() => {
    if (browserSdAvailable && !running && !startPending) {
      void refreshSdDirectory("/");
    }
  }, [browserSdAvailable, refreshSdDirectory, running, startPending]);

  const syncSerialScroll = useCallback(() => {
    const serialConsole = serialConsoleRef.current;
    if (!serialConsole) return;
    const computedLineHeight = Number.parseFloat(window.getComputedStyle(serialConsole).lineHeight);
    const lineHeight = Number.isFinite(computedLineHeight) && computedLineHeight > 0 ? computedLineHeight : 18;
    const remainder = serialConsole.clientHeight > 0 ? Math.round(serialConsole.clientHeight % lineHeight) : 0;
    if (logEndRef.current) {
      logEndRef.current.style.height = remainder > 0 ? `${remainder}px` : "0px";
    }
    serialConsole.scrollTop = serialConsole.scrollHeight;
  }, []);

  useEffect(() => {
    syncSerialScroll();
  }, [filteredSerial.visibleLines, syncSerialScroll]);

  useEffect(() => {
    const serialConsole = serialConsoleRef.current;
    if (!serialConsole || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      syncSerialScroll();
    });
    observer.observe(serialConsole);
    return () => observer.disconnect();
  }, [panelOpen, syncSerialScroll]);

  const cancelBoot = async () => {
    bootTokenRef.current += 1;
    boardSwitchTokenRef.current += 1;
    setStartPending(false);
    setRunning(false);
    setHasRenderedFrame(false);
    setBootProgress(null);
    setStatus({ kind: "translation", key: "statusStopped" });
    try {
      pressedPointerButtonsRef.current.clear();
      await hostBridge.releaseButtons().catch(() => false);
      await hostBridge.stopSim().catch(() => undefined);
    } catch {
      // Best-effort abort while boot is in progress.
    }
  };

  const quickStartSim = async () => {
    if (!launchAvailable || startPending || sdImportPending.current) {
      if (!launchAvailable) {
        setStatus({ kind: "translation", key: "statusRuntimeUnavailable" });
      }
      return;
    }
    const bootToken = ++bootTokenRef.current;
    setError(null);
    setHasRenderedFrame(false);
    setBootProgress({ scope: "boot", stage: "fetching_firmware", percent: 8 });
    setStartPending(true);
    try {
      const hostLocation = createSimulatedLocation();
      const firmwarePath = selectedFirmwarePath;
      const res = await hostBridge.startSim(board.id, firmwarePath, hostLocation);
      if (bootTokenRef.current !== bootToken) {
        if (res === "started" || res === "already_running") {
          void hostBridge.stopSim().catch(() => undefined);
        }
        return;
      }
      applyRpcStatus("start_sim", res);
      if (res === "started" || res === "already_running") {
        firmwarePathRef.current = firmwarePath;
        const selected = firmwareOptions.find((option) => option.path === firmwarePath);
        setFirmwareName(
          selected
            ? formatFirmwareOptionLabel(selected, locale, matchingFirmware.length > 1)
            : firmwarePath
              ? firmwarePath.split(/[\\/]/).pop() || firmwarePath
              : null,
        );
        setBootProgress((prev) => prev ?? { scope: "boot", stage: "waiting_frame", percent: 90 });
        setRunning(true);
      } else if (res === BROWSER_SIMULATOR_RUNTIME_UNAVAILABLE) {
        setBootProgress(null);
        setStatus({ kind: "translation", key: "statusRuntimeUnavailable" });
      }
    } catch (e) {
      if (bootTokenRef.current !== bootToken) return;
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setError(msg);
      setBootProgress(null);
      setStatus({ kind: "translation", key: "statusStartError" });
    } finally {
      if (bootTokenRef.current === bootToken) {
        setStartPending(false);
      }
    }
  };

  const startSim = async () => {
    if (startPending || sdImportPending.current) return;
    setError(null);
    setHasRenderedFrame(false);
    setStartPending(true);
    try {
      const firmwarePath = await hostBridge.chooseFirmware(board.id, t("filePickerFirmwareFilter"));
      if (firmwarePath === undefined) {
        return;
      }

      setBootProgress({ scope: "boot", stage: "fetching_firmware", percent: 10 });
      const hostLocation = createSimulatedLocation();
      const res = await hostBridge.startSim(board.id, firmwarePath, hostLocation);
      applyRpcStatus("start_sim", res);
      if (res === "started" || res === "already_running") {
        firmwarePathRef.current = firmwarePath;
        setFirmwareName(firmwarePath.split(/[\\/]/).pop() || firmwarePath);
        setRunning(true);
      } else if (res === BROWSER_SIMULATOR_RUNTIME_UNAVAILABLE) {
        setBootProgress(null);
        setStatus({ kind: "translation", key: "statusRuntimeUnavailable" });
      }
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setError(msg);
      setBootProgress(null);
      setStatus({ kind: "translation", key: "statusStartError" });
    } finally {
      setStartPending(false);
    }
  };

  const stopSim = async () => {
    bootTokenRef.current += 1;
    boardSwitchTokenRef.current += 1;
    setError(null);
    try {
      pressedPointerButtonsRef.current.clear();
      await hostBridge.releaseButtons().catch(() => false);
      const res = await hostBridge.stopSim();
      applyRpcStatus("stop_sim", res);
      setRunning(false);
      setHasRenderedFrame(false);
      setBootProgress(null);
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setError(msg);
      setStatus({ kind: "translation", key: "statusStopError" });
    }
  };

  const clearLog = () => setLogLines([]);

  const handleLocaleChange = (nextLocale: SimulatorLocale) => {
    setLocale(nextLocale);
    saveSimulatorLocalePreference(nextLocale);
  };

  const handleBoardChange = (nextBoardId: string) => {
    if (startPending || sdImportPending.current || nextBoardId === selectedBoardId) return;
    const nextBoard = getSimulatorBoard(nextBoardId);
    const wasRunning = running;
    setSelectedBoardId(nextBoard.id);
    setError(null);
    setLogLines([]);
    firmwarePathRef.current = "";
    setFirmwareName(null);
    setSelectedFirmwarePath("");
    setSdPath("/");
    setSdEntries([]);
    setSdLoadedOnce(false);
    setPendingDeleteSdEntry(null);
    setHasRenderedFrame(false);
    setBootProgress(null);
    if (!wasRunning) return;

    const switchToken = ++boardSwitchTokenRef.current;
    setStartPending(true);
    setBootProgress({ scope: "boot", stage: "fetching_firmware", percent: 10 });
    void (async () => {
      try {
        pressedPointerButtonsRef.current.clear();
        await hostBridge.releaseButtons().catch(() => false);
        await hostBridge.stopSim();
        setRunning(false);
        let nextFirmwarePath = "";
        let nextFirmwareLabel: string | null = null;
        if (typeof hostBridge.listFirmwareOptions === "function") {
          const options = (await hostBridge.listFirmwareOptions(nextBoard.id)).filter(
            (option) => option.boardId === nextBoard.id,
          );
          if (boardSwitchTokenRef.current !== switchToken) return;
          setFirmwareOptions(options);
          if (options.length === 0) {
            setBootProgress(null);
            setStatus({ kind: "translation", key: "statusRuntimeUnavailable" });
            return;
          }
          nextFirmwarePath = options[0].path;
          nextFirmwareLabel = formatFirmwareOptionLabel(options[0], locale, options.length > 1);
          setSelectedFirmwarePath(nextFirmwarePath);
        }
        const res = await hostBridge.startSim(nextBoard.id, nextFirmwarePath, createSimulatedLocation());
        if (boardSwitchTokenRef.current !== switchToken) return;
        applyRpcStatus("start_sim", res);
        if (res === "started" || res === "already_running") {
          firmwarePathRef.current = nextFirmwarePath;
          setFirmwareName(
            nextFirmwareLabel ?? (nextFirmwarePath ? nextFirmwarePath.split(/[\\/]/).pop() || nextFirmwarePath : null),
          );
          setRunning(true);
        } else if (res === BROWSER_SIMULATOR_RUNTIME_UNAVAILABLE) {
          setBootProgress(null);
          setStatus({ kind: "translation", key: "statusRuntimeUnavailable" });
        }
      } catch (e) {
        if (boardSwitchTokenRef.current !== switchToken) return;
        const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
        setError(msg);
        setBootProgress(null);
        setStatus({ kind: "translation", key: "statusStartError" });
      } finally {
        if (boardSwitchTokenRef.current === switchToken) {
          setStartPending(false);
        }
      }
    })();
  };

  const openSdDirectory = (path: string) => {
    if (sdLockedBySession) return;
    void refreshSdDirectory(path);
  };

  const openSdParent = () => {
    if (sdPath === "/" || sdLockedBySession) return;
    const parent = sdPath.slice(0, sdPath.lastIndexOf("/")) || "/";
    void refreshSdDirectory(parent);
  };

  const importSdFiles = async (files: FileList | null, preserveRelativePath: boolean) => {
    if (!files || files.length === 0 || sdLockedBySession) return;
    setSdBusy("write");
    setSdMessage("");
    try {
      for (const file of Array.from(files)) {
        const relativePath = preserveRelativePath
          ? (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
          : file.name;
        const targetPath = normalizeSdChildPath(sdPath, relativePath);
        const bytes = new Uint8Array(await file.arrayBuffer());
        await hostBridge.writeSdFile(board.id, targetPath, bytes);
      }
      setSdMessage(`${t("sdStatusImported")}: ${files.length}`);
      await refreshSdDirectory(sdPath);
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setSdMessage(msg);
    } finally {
      setSdBusy("idle");
      if (fileInputRef.current) fileInputRef.current.value = "";
      if (folderInputRef.current) folderInputRef.current.value = "";
    }
  };

  const createSdFolder = async () => {
    const folder = newFolderName.trim();
    if (!folder || sdLockedBySession) return;
    setSdBusy("write");
    setSdMessage("");
    try {
      await hostBridge.createSdDirectory(board.id, normalizeSdChildPath(sdPath, folder));
      setNewFolderName("");
      await refreshSdDirectory(sdPath);
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setSdMessage(msg);
    } finally {
      setSdBusy("idle");
    }
  };

  const downloadSdFile = async (entry: SimulatorSdEntry) => {
    if (entry.kind !== "file" || sdLockedBySession) return;
    setSdBusy("read");
    setSdMessage("");
    try {
      const file = await hostBridge.readSdFile(board.id, entry.path);
      const blob = new Blob([file.bytes]);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = entry.name;
      anchor.click();
      URL.revokeObjectURL(url);
      setSdMessage(`${t("sdStatusDownloaded")}: ${entry.name}`);
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setSdMessage(msg);
    } finally {
      setSdBusy("idle");
    }
  };

  const downloadSdImage = async () => {
    if (sdLockedBySession || !hostBridge.exportSdImage) return;
    setSdBusy("backup");
    setSdMessage("");
    try {
      const image = await hostBridge.exportSdImage(board.id);
      const blob = new Blob([image.bytes], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `panda-${board.id}-sd-card.img`;
      anchor.click();
      URL.revokeObjectURL(url);
      setSdMessage(t(image.templateConflict ? "sdStatusConflictExported" : "sdStatusBackupDownloaded"));
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setSdMessage(msg);
    } finally {
      setSdBusy("idle");
    }
  };

  const importSdImage = async (file: File | null) => {
    if (!file || running || startPending || sdImportPending.current || !hostBridge.importSdImage) return;
    const owner = sdImportOwner.current;
    if (owner.boardId !== board.id || owner.hostBridge !== hostBridge || owner.running || owner.startPending) return;
    sdImportPending.current = true;
    setPendingSdImage(null);
    setSdBusy("restore");
    setSdMessage("");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (sdImportOwner.current !== owner) return;
      await hostBridge.importSdImage(board.id, bytes);
      if (sdImportOwner.current !== owner) return;
      await refreshSdDirectory(sdPath);
      setSdMessage(t("sdStatusRestored"));
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setSdMessage(msg);
    } finally {
      sdImportPending.current = false;
      setSdBusy("idle");
      if (sdImageInputRef.current) sdImageInputRef.current.value = "";
    }
  };

  const deleteSdEntry = async (entry: SimulatorSdEntry) => {
    if (sdLockedBySession) return;
    setSdBusy("delete");
    setSdMessage("");
    setPendingDeleteSdEntry(null);
    try {
      await hostBridge.deleteSdPath(board.id, entry.path, entry.kind === "directory");
      await refreshSdDirectory(sdPath);
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setSdMessage(msg);
    } finally {
      setSdBusy("idle");
    }
  };

  const requestDeleteSdEntry = (entry: SimulatorSdEntry) => {
    if (sdLockedBySession) return;
    if (isSystemSdEntry(entry)) {
      setPendingDeleteSdEntry(entry);
      return;
    }
    void deleteSdEntry(entry);
  };

  const sendButton = useCallback(
    (button: number, pressed: boolean) => hostBridge.injectButton(button, pressed).catch(() => false),
    [hostBridge],
  );

  const sendButtonClick = useCallback(
    async (button: number) => {
      const click = buttonClickTailRef.current
        .catch(() => undefined)
        .then(async () => {
          await sendButton(button, true);
          await new Promise((r) => setTimeout(r, BUTTON_CLICK_HOLD_MS));
          await sendButton(button, false);
          await new Promise((r) => setTimeout(r, BUTTON_CLICK_SETTLE_MS));
        });
      buttonClickTailRef.current = click;
      await click;
    },
    [sendButton],
  );

  const pressHardwareButton = (button: number) => {
    pressedPointerButtonsRef.current.add(button);
    void sendButton(button, true);
  };

  const releaseHardwareButton = (button: number) => {
    if (!pressedPointerButtonsRef.current.has(button)) return;
    pressedPointerButtonsRef.current.delete(button);
    void sendButton(button, false);
  };

  const resetSim = async () => {
    setError(null);
    try {
      pressedPointerButtonsRef.current.clear();
      await hostBridge.releaseButtons().catch(() => false);
      setRunning(false);
      setHasRenderedFrame(false);
      setBootProgress({ scope: "boot", stage: "starting_qemu", percent: 45 });
      setStatus({ kind: "translation", key: "statusResetRebooting" });
      const firmwarePath = firmwarePathRef.current;
      const hostLocation = createSimulatedLocation();
      const res = await hostBridge.fullRebootSim(board.id, firmwarePath, hostLocation);
      applyRpcStatus("reset_sim", res);
      if (res.startsWith("started") || res.startsWith("already_running")) {
        setRunning(true);
      } else {
        setBootProgress(null);
      }
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message ?? String(e);
      setError(msg);
      setBootProgress(null);
      setStatus({ kind: "translation", key: "statusResetError" });
    }
  };

  useEffect(() => {
    const uiWidth = board.outputWidth;
    const uiHeight = board.outputHeight;
    const centerX = uiWidth / 2;
    const centerY = uiHeight / 2;
    const swipePixels = Math.round(Math.min(uiWidth, uiHeight) * 0.4);
    const bindings = resolveBoardKeyboardBindings(board);
    const hardwareButtonIds = bindings.hardwareKeys.map((key) => key.id);

    const sendTouch = (action: number, x: number, y: number) => {
      return hostBridge.injectTouch({ action, x, y, fingerId: 0 }).catch(() => false);
    };

    const sendSwipe = async (dx: number, dy: number) => {
      const endX = Math.max(0, Math.min(uiWidth - 1, centerX + dx));
      const endY = Math.max(0, Math.min(uiHeight - 1, centerY + dy));
      await sendTouch(1, centerX, centerY);
      for (let i = 1; i <= 3; i++) {
        const progress = i / 3;
        await new Promise((r) => setTimeout(r, 50));
        await sendTouch(2, Math.round(centerX + dx * progress), Math.round(centerY + dy * progress));
      }
      await sendTouch(3, endX, endY);
    };

    const sendTap = async () => {
      await sendTouch(1, centerX, centerY);
      await new Promise((r) => setTimeout(r, 50));
      await sendTouch(3, centerX, centerY);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;

      if (e.key >= "1" && e.key <= "9") {
        const index = Number(e.key) - 1;
        if (hardwareButtonIds[index] !== undefined) {
          e.preventDefault();
          void sendButton(hardwareButtonIds[index], true);
        }
        return;
      }

      switch (e.key) {
        case "ArrowLeft":
          if (bindings.supportsTouch) {
            e.preventDefault();
            void sendSwipe(-swipePixels, 0);
          } else if (bindings.leftKey) {
            e.preventDefault();
            if (!e.repeat) void sendButtonClick(bindings.leftKey.id);
          }
          break;
        case "ArrowRight":
          if (bindings.supportsTouch) {
            e.preventDefault();
            void sendSwipe(swipePixels, 0);
          } else if (bindings.rightKey) {
            e.preventDefault();
            if (!e.repeat) void sendButtonClick(bindings.rightKey.id);
          }
          break;
        case "ArrowUp":
          if (bindings.supportsTouch) {
            e.preventDefault();
            void sendSwipe(0, -swipePixels);
          } else if (bindings.upKey) {
            e.preventDefault();
            if (!e.repeat) void sendButtonClick(bindings.upKey.id);
          }
          break;
        case "ArrowDown":
          if (bindings.supportsTouch) {
            e.preventDefault();
            void sendSwipe(0, swipePixels);
          } else if (bindings.downKey) {
            e.preventDefault();
            if (!e.repeat) void sendButtonClick(bindings.downKey.id);
          }
          break;
        case " ":
          if (bindings.supportsTouch) {
            e.preventDefault();
            void sendTap();
          }
          break;
        case "Enter":
        case "NumpadEnter":
          if (e.repeat || !bindings.confirmKey) break;
          e.preventDefault();
          void sendButtonClick(bindings.confirmKey.id);
          break;
        case "Escape":
          if (e.repeat || !bindings.backKey) break;
          e.preventDefault();
          void sendButtonClick(bindings.backKey.id);
          break;
        default:
          break;
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;

      if (e.key >= "1" && e.key <= "9") {
        const index = Number(e.key) - 1;
        if (hardwareButtonIds[index] !== undefined) {
          void sendButton(hardwareButtonIds[index], false);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [hostBridge, sendButton, sendButtonClick, board]);

  const bootStageText = (() => {
    switch (bootProgress?.stage) {
      case "fetching_firmware":
        return t("bootStageFetchingFirmware");
      case "fetching_runtime":
        return t("bootStageFetchingRuntime");
      case "mounting_sd":
        return t("bootStageMountingSd");
      case "starting_qemu":
        return t("bootStageStartingQemu");
      default:
        return t("bootStageWaitingFrame");
    }
  })();

  const hasKnownSdPercent = typeof sdProgress?.percent === "number" && sdProgress.percent > 0;

  const sdProgressText = (() => {
    if (!sdProgress) return t("sdBusy");
    const stageLabel =
      sdProgress.stage === "downloading"
        ? t("sdStageDownloading")
        : sdProgress.stage === "decompressing"
          ? t("sdStageDecompressing")
          : sdProgress.stage === "reading"
            ? t("sdStageReading")
            : t("sdStageMounting");
    const pct = hasKnownSdPercent ? ` ${sdProgress.percent}%` : "";
    const bytes =
      typeof sdProgress.loadedBytes === "number" && sdProgress.loadedBytes > 0
        ? typeof sdProgress.totalBytes === "number" && sdProgress.totalBytes > 0
          ? ` (${formatByteSize(sdProgress.loadedBytes)} / ${formatByteSize(sdProgress.totalBytes)})`
          : ` (${formatByteSize(sdProgress.loadedBytes)})`
        : "";
    return `${stageLabel}${pct}${bytes}`;
  })();

  const sdCountSummary = sdLoadedOnce
    ? formatSdItemCount(visibleSdEntries.length, hiddenSystemSdCount, locale)
    : "";

  const overlayModifier = panelDisplayScale > 0 ? " panel-screen-overlay--stage-viewport" : "";

  const screenOverlay = isBooting ? (
    <div
      className={`panel-screen-overlay panel-screen-overlay--boot${overlayModifier}`}
      role="status"
      aria-live="polite"
    >
      <div className="panel-screen-overlay__card">
        <div className="panel-screen-overlay__eyebrow">
          {shortSimulatorBoardName(board)} · {board.outputWidth}×{board.outputHeight}
        </div>
        <strong className="panel-screen-overlay__title">{t("bootOverlayTitle")}</strong>
        <div className="panel-progress-track" aria-hidden="true">
          <div
            className="panel-progress-fill"
            style={{ width: `${Math.max(12, bootProgress?.percent ?? 65)}%` }}
          />
        </div>
        <p className="panel-screen-overlay__subtitle">
          {bootStageText}
          {bootElapsedSeconds > 0 ? ` (${bootElapsedSeconds}s)` : ""}
        </p>
        <button
          type="button"
          className="pds-btn panel-screen-overlay__cancel"
          onClick={() => void (running ? stopSim() : cancelBoot())}
        >
          {running ? t("buttonStop") : t("buttonCancel")}
        </button>
      </div>
    </div>
  ) : !running ? (
    <div className={`panel-screen-overlay panel-screen-overlay--idle${overlayModifier}`}>
      <div className="panel-screen-overlay__card">
        <div className="panel-screen-overlay__eyebrow">
          {shortSimulatorBoardName(board)} · {board.outputWidth}×{board.outputHeight} · {board.framebufferFormat}
          {!boardSupportsTouch(board) ? ` · ${locale === "en" ? "Keys" : "按键"}` : ""}
        </div>
        <strong className="panel-screen-overlay__title">Panda AI OS</strong>
        <p className="panel-screen-overlay__subtitle">
          {launchAvailable ? t("idleOverlaySubtitle") : t("idleOverlayUnavailable")}
        </p>
        <button
          type="button"
          className="pds-btn pds-btn--primary panel-screen-overlay__cta"
          aria-label={t("buttonBootOs")}
          disabled={!launchAvailable || startPending || sdBusy === "restore"}
          onClick={() => void quickStartSim()}
        >
          {t("buttonQuickLaunch")}
        </button>
        <p className="panel-screen-overlay__locale-note">
          {activeGuestProfile === "latin" ? t("guestLocaleLatinHint") : t("guestLocaleDefaultHint")}
        </p>
      </div>
    </div>
  ) : null;

  return (
    <div className="pds-root ide-shell">
      <header className="ide-titlebar">
        <div className="ide-titlebar__title">
          <span className="ide-titlebar__mark" aria-hidden="true">P</span>
          <span className="ide-titlebar__name">{t("appTitle")}</span>
          <span className="ide-titlebar__subtitle">{t("appSubtitle")}</span>
        </div>

        <div className="ide-titlebar__selectors">
          <label
            className={
              sidebarOpen
                ? "ide-toolbar-field ide-toolbar-field--board ide-toolbar-field--desktop-hidden"
                : "ide-toolbar-field ide-toolbar-field--board"
            }
          >
            <span>{t("deviceLabel")}</span>
            <select
              className="pds-select ide-toolbar-select ide-toolbar-select--board"
              name="simulatorBoard"
              aria-label="Board"
              value={selectedBoardId}
              disabled={startPending || sdBusy === "restore"}
              onChange={(event) => handleBoardChange(event.currentTarget.value)}
            >
              {SIMULATOR_BOARDS.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {shortSimulatorBoardName(candidate)}
                </option>
              ))}
            </select>
          </label>
          <label className="ide-toolbar-field ide-toolbar-field--firmware">
            <span>{t("firmwareLabel")}</span>
            {firmwareCatalogAvailable ? (
              <select
                className="pds-select ide-toolbar-select ide-toolbar-select--firmware"
                name="simulatorFirmware"
                value={selectedFirmwarePath}
                disabled={running || startPending || firmwareOptions.length === 0}
                onChange={(event) => {
                  const path = event.currentTarget.value;
                  setSelectedFirmwarePath(path);
                  const chosen = firmwareOptions.find((option) => option.path === path);
                  setFirmwareName(
                    chosen ? formatFirmwareOptionLabel(chosen, locale, matchingFirmware.length > 1) : null,
                  );
                }}
              >
                {firmwareOptions.length > 0 ? (
                  firmwareOptions.map((option) => (
                    <option key={option.id} value={option.path}>
                      {formatFirmwareOptionLabel(option, locale, firmwareOptions.length > 1)}
                    </option>
                  ))
                ) : (
                  <option value="">{t("firmwareUnavailable")}</option>
                )}
              </select>
            ) : (
              <button
                type="button"
                className="pds-btn ide-toolbar-firmware-button"
                disabled={running || startPending || sdBusy === "restore"}
                onClick={startSim}
              >
                {t("buttonChooseFirmware")}
              </button>
            )}
          </label>
        </div>

        <div className="ide-titlebar__actions" aria-label={t("runControlsAria")}>
          <div className="ide-titlebar__primary-actions">
            {running ? (
              <button type="button" className="pds-btn pds-btn--danger" onClick={() => void stopSim()}>
                {t("buttonStop")}
              </button>
            ) : startPending ? (
              <button type="button" className="pds-btn pds-btn--danger" onClick={() => void cancelBoot()}>
                {t("buttonCancel")}
              </button>
            ) : (
              <button
                type="button"
                className="pds-btn pds-btn--primary"
                disabled={!launchAvailable || sdBusy === "restore"}
                onClick={() => void quickStartSim()}
              >
                {t("buttonQuickLaunch")}
              </button>
            )}
            <button
              className="pds-btn"
              disabled={!running || startPending}
              title={t("hardwareKeyResetTitle")}
              onClick={() => void resetSim()}
            >
              {t("hardwareKeyReset")}
            </button>
            <button
              type="button"
              className={
                mobileMenuOpen
                  ? "pds-btn pds-btn--icon ide-titlebar__menu-btn ide-titlebar__menu-btn--open"
                  : "pds-btn pds-btn--icon ide-titlebar__menu-btn"
              }
              aria-label={t("buttonMenuAria")}
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((open) => !open)}
            >
              <MenuIcon />
            </button>
          </div>

          <div
            className={
              mobileMenuOpen
                ? "ide-titlebar__secondary ide-titlebar__secondary--open"
                : "ide-titlebar__secondary"
            }
          >
            <nav className="ide-titlebar__nav" aria-label="Panda ecosystem">
              <a
                className="pds-btn pds-btn--ghost ide-nav-link"
                href="https://developer.pandacat.ai/docs/studio"
                target="_blank"
                rel="noreferrer"
              >
                {t("navDocs")}
              </a>
              <a
                className="pds-btn pds-btn--ghost ide-nav-link"
                href="https://developer.pandacat.ai/studio"
                target="_blank"
                rel="noreferrer"
              >
                {t("navStudio")}
              </a>
            </nav>

            <label className="ide-titlebar__language">
              <span>{t("localeLabel")}</span>
              <select
                className="pds-select ide-titlebar__language-select"
                name="simulatorLocale"
                value={locale}
                aria-label={t("localeLabel")}
                onChange={(event) => handleLocaleChange(event.currentTarget.value as SimulatorLocale)}
              >
                {SUPPORTED_SIMULATOR_LOCALES.map((supportedLocale) => (
                  <option key={supportedLocale.code} value={supportedLocale.code}>
                    {supportedLocale.label}
                  </option>
                ))}
              </select>
            </label>

            <fieldset className="ide-titlebar__theme">
              <legend>{t("themeLabel")}</legend>
              <div className="ide-theme-segmented" role="radiogroup" aria-label={t("themeLabel")}>
                {(
                  [
                    ["light", t("themeLight")],
                    ["dark", t("themeDark")],
                    ["system", t("themeSystem")],
                  ] as const
                ).map(([value, label]) => (
                  <label className="ide-theme-segmented__option" key={value}>
                    <input
                      type="radio"
                      name="simulatorTheme"
                      value={value}
                      checked={themePreference === value}
                      aria-label={label}
                      onChange={(event) => onThemePreferenceChange?.(parseThemePreference(event.currentTarget.value))}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <a
              className="pds-btn ide-github-link"
              href="https://github.com/Panda-Intelligence/panda-ai-os-simulator"
              target="_blank"
              rel="noreferrer"
              aria-label={t("githubLink")}
            >
              GitHub
            </a>
          </div>
        </div>
      </header>

      <div className="ide-body">
        <nav className="pds-activitybar" aria-label="Simulator views">
          <button
            type="button"
            className={sidebarOpen ? "pds-activitybar__btn pds-activitybar__btn--active" : "pds-activitybar__btn"}
            aria-label={t("toggleSidebarAria")}
            aria-pressed={sidebarOpen}
            title={t("toggleSidebarAria")}
            onClick={() => setSidebarOpen((open) => !open)}
          >
            <DeviceIcon />
          </button>
          <button
            type="button"
            className={panelOpen ? "pds-activitybar__btn pds-activitybar__btn--active" : "pds-activitybar__btn"}
            aria-label={t("togglePanelAria")}
            aria-pressed={panelOpen}
            title={t("togglePanelAria")}
            onClick={() => setPanelOpen((open) => !open)}
          >
            <TerminalIcon />
          </button>
        </nav>

        {sidebarOpen && (
          <aside className="ide-sidebar ide-sidebar--boards" aria-label={t("devicePickerAria")}>
            <section className="ide-sidebar__group ide-session-summary" title={selectedFirmwareDisplay}>
              <div className="ide-session-summary__row">
                <span
                  className={running ? "ide-statusbar__dot ide-statusbar__dot--on" : "ide-statusbar__dot"}
                  aria-hidden="true"
                />
                <strong title={statusText} data-status-raw={effectiveStatus.raw}>
                  {statusLabel}
                </strong>
              </div>
            </section>
            <section className="ide-sidebar__group ide-sidebar__group--boards">
              <h2 className="pds-section-title">{t("deviceLabel")}</h2>
              <div className="ide-board-list" aria-label={t("devicePickerAria")}>
                {SIMULATOR_BOARDS.map((candidate) => {
                  const isDefault = candidate.id === DEFAULT_SIMULATOR_BOARD_ID;
                  const roleTag = isDefault
                    ? t("boardTagDefault")
                    : candidate.id === "s3wroom"
                      ? t("boardTagBringUp")
                      : t("boardTagReference");
                  return (
                    <button
                      key={candidate.id}
                      type="button"
                      className={
                        candidate.id === board.id ? "ide-board-card ide-board-card--active" : "ide-board-card"
                      }
                      disabled={startPending}
                      onClick={() => handleBoardChange(candidate.id)}
                    >
                      <span className="ide-board-card__name">{shortSimulatorBoardName(candidate)}</span>
                      <span className="ide-board-card__meta-row">
                        <span className="ide-board-card__meta">
                          {candidate.outputWidth}×{candidate.outputHeight} · {candidate.framebufferFormat}
                        </span>
                        <span
                          className={
                            isDefault ? "ide-board-card__tag ide-board-card__tag--default" : "ide-board-card__tag"
                          }
                        >
                          {roleTag}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          </aside>
        )}

        <main className="ide-main">
          <div className="ide-stage-viewport">
            <div
              ref={deviceStageRef}
              className={deviceStageClassName}
              aria-label={t("panelAria")}
              onPointerDown={(event) => {
                if (panelDisplayScale === 0 || running || event.button !== 0) return;
                const target = event.target as HTMLElement | null;
                if (target?.closest("button, a, input, select")) return;
                const stage = deviceStageRef.current;
                if (!stage) return;
                stagePanRef.current = {
                  pointerId: event.pointerId,
                  startX: event.clientX,
                  startY: event.clientY,
                  scrollLeft: stage.scrollLeft,
                  scrollTop: stage.scrollTop,
                };
                setIsPanningStage(true);
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                const pan = stagePanRef.current;
                const stage = deviceStageRef.current;
                if (!pan || !stage || pan.pointerId !== event.pointerId) return;
                stage.scrollLeft = pan.scrollLeft - (event.clientX - pan.startX);
                stage.scrollTop = pan.scrollTop - (event.clientY - pan.startY);
              }}
              onPointerUp={(event) => {
                if (stagePanRef.current?.pointerId === event.pointerId) {
                  stagePanRef.current = null;
                  setIsPanningStage(false);
                }
              }}
              onPointerCancel={(event) => {
                if (stagePanRef.current?.pointerId === event.pointerId) {
                  stagePanRef.current = null;
                  setIsPanningStage(false);
                }
              }}
            >
              {error && <pre className="pds-error ide-device-stage__error">{error}</pre>}
              <PanelCanvas
                ariaLabel={t("panelAria")}
                hostBridge={hostBridge}
                board={board}
                displayScale={panelDisplayScale}
                locale={locale}
                screenOverlay={panelDisplayScale === 0 ? screenOverlay : null}
                onFrameRendered={() => {
                  setHasRenderedFrame(true);
                  setBootProgress(null);
                }}
                onReset={running ? () => void resetSim() : undefined}
              />
            </div>
            {panelDisplayScale > 0 && screenOverlay}
            {panelDisplayScale > 0 && (
              <div className="ide-stage-zoombar" role="toolbar" aria-label={t("displayModeAria")}>
                <span className="ide-stage-zoombar__scale">{panelDisplayScale === 2 ? "2×" : "1:1"}</span>
                <button
                  type="button"
                  className="pds-btn ide-stage-zoombar__btn"
                  onClick={recenterStage}
                >
                  {t("stageRecenter")}
                </button>
                <button
                  type="button"
                  className="pds-btn pds-btn--primary ide-stage-zoombar__btn"
                  onClick={() => setPanelDisplayMode("fit")}
                >
                  {t("stageFitToView")}
                </button>
              </div>
            )}
          </div>

          {panelOpen && (
            <section className="ide-bottom" aria-label={t("serialConsoleAria")}>
              <div className="ide-bottom__head">
                <div className="pds-tabs">
                  <button type="button" className="pds-tab pds-tab--active">
                    {t("serialTabLabel")}
                  </button>
                  {!verboseSerial && filteredSerial.hiddenCount > 0 ? (
                    <span className="ide-bottom__filter-badge">
                      {filteredSerial.hiddenCount} {t("serialHiddenTraceHint")}
                    </span>
                  ) : null}
                </div>
                <div className="ide-bottom__actions" aria-label={t("serialConsoleAria")}>
                  <label className="ide-bottom__toggle">
                    <input
                      type="checkbox"
                      checked={verboseSerial}
                      onChange={(event) => setVerboseSerial(event.currentTarget.checked)}
                    />
                    <span>{t("serialVerboseToggle")}</span>
                  </label>
                  <button
                    type="button"
                    className="pds-btn ide-bottom__action"
                    onClick={() => {
                      void navigator.clipboard.writeText(filteredSerial.visibleLines.join("\n"));
                    }}
                  >
                    {t("buttonCopyLog")}
                  </button>
                  <button type="button" className="pds-btn ide-bottom__action" onClick={clearLog}>
                    {t("buttonClearLog")}
                  </button>
                </div>
              </div>
              <div className="ide-bottom__console-frame">
                <div ref={serialConsoleRef} className="pds-console ide-bottom__console">
                  {filteredSerial.visibleLines.length === 0 ? (
                    <span className="pds-console__empty">{t("serialNoOutput")}</span>
                  ) : (
                    filteredSerial.visibleLines.map((line, i) => <div key={i}>{line || "\u00a0"}</div>)
                  )}
                  <div ref={logEndRef} />
                </div>
              </div>
            </section>
          )}
        </main>

        <aside className="ide-inspector" aria-label="Inspector">
          <div className="ide-inspector__header">
            <div className="ide-inspector__title-block">
              <strong>{shortSimulatorBoardName(board)}</strong>
              <span className="ide-inspector__spec-line" title={summarizeSimulatorBoard(board)}>
                {inspectorSpecs.primary}
              </span>
              <span className="ide-inspector__spec-line">{inspectorSpecs.secondary}</span>
            </div>
            <span
              className={running ? "pds-pill pds-pill--running" : "pds-pill"}
              title={statusText}
              aria-label={statusText}
              data-status-raw={effectiveStatus.raw}
            >
              {statusLabel}
            </span>
          </div>

          <section className="ide-inspector__group">
            <div className="ide-inspector__group-head">
              <h2 className="pds-section-title">{t("guestProfileLabel")}</h2>
              <span className="ide-inspector__badge">
                {activeGuestProfile === "latin" ? t("guestProfileLatin") : t("guestProfileDefault")}
              </span>
            </div>
            <p className="ide-inspector__hint">
              {activeGuestProfile === "latin" ? t("guestLocaleLatinHint") : t("guestLocaleDefaultHint")}
            </p>
          </section>

          <section className="ide-inspector__group ide-inspector__group--mobile-location">
            <div className="ide-inspector__group-head">
              <h2 className="pds-section-title">{t("simulatedLocationLabel")}</h2>
              <button
                type="button"
                className="pds-btn ide-bottom__action ide-mobile-location__toggle"
                aria-expanded={mobileLocationOpen}
                onClick={() => setMobileLocationOpen((open) => !open)}
              >
                {t("simulatedCityLondon")} {mobileLocationOpen ? "▴" : "▾"}
              </button>
            </div>
            {mobileLocationOpen && (
              <div className="ide-mobile-location__details">
                <dl className="pds-kv ide-location-popover__kv">
                  <dt>{t("simulatedLocationTzLabel")}</dt>
                  <dd>Europe/London</dd>
                  <dt>{t("simulatedLocationCoordsLabel")}</dt>
                  <dd>51.5074° N, 0.1278° W</dd>
                  <dt>{t("simulatedLocationClockLabel")}</dt>
                  <dd>{t("simulatedLocationClockValue")}</dd>
                </dl>
                <p className="ide-inspector__hint">{t("simulatedLocationPresetNote")}</p>
              </div>
            )}
          </section>

          <section className="ide-inspector__group">
            <div className="ide-inspector__group-head">
              <h2 className="pds-section-title">{t("displayModeLabel")}</h2>
              <span>
                {board.outputWidth}×{board.outputHeight}
              </span>
            </div>
            <select
              className="pds-select"
              name="panelDisplayMode"
              value={panelDisplayMode}
              aria-label={t("displayModeAria")}
              onChange={(event) => setPanelDisplayMode(event.currentTarget.value as PanelDisplayMode)}
            >
              <option value="fit">{t("displayModeFit")}</option>
              <option value="1x">{t("displayModeOneToOne")}</option>
              <option value="2x">{t("displayModeTwoX")}</option>
            </select>
          </section>

          <section className="ide-inspector__group">
            <h2 className="pds-section-title">{t("hardwareKeysTitle")}</h2>
            <div className="ide-inspector__keys" aria-label={t("hardwareKeysAria")}>
              {board.keyMap.map(({ id, label }, index) => {
                const localizedLabel = localizeHardwareKeyLabel(label, locale);
                return (
                  <button
                    key={id}
                    type="button"
                    className="pds-btn ide-key"
                    title={`${localizedLabel} (${index + 1})`}
                    onPointerDown={() => pressHardwareButton(id)}
                    onPointerUp={() => releaseHardwareButton(id)}
                    onPointerCancel={() => releaseHardwareButton(id)}
                    onPointerLeave={() => releaseHardwareButton(id)}
                  >
                    {localizedLabel}
                  </button>
                );
              })}
            </div>
          </section>

          {browserSdAvailable && (
            <section className="ide-inspector__group ide-inspector__group--sd">
              <div className="ide-inspector__group-head">
                <h2 className="pds-section-title">{t("sdCardTitle")}</h2>
                {sdCountSummary ? <span className="ide-sdcard__count">{sdCountSummary}</span> : null}
              </div>
              {sdBusy !== "idle" && (
                <div className="ide-sdcard__progress ide-sdcard__progress--banner" role="status" aria-live="polite">
                  <div className="ide-progress-track" aria-hidden="true">
                    <div
                      className={
                        hasKnownSdPercent
                          ? "ide-progress-fill"
                          : "ide-progress-fill ide-progress-fill--indeterminate"
                      }
                      style={
                        hasKnownSdPercent && sdProgress?.percent !== null && sdProgress?.percent !== undefined
                          ? { width: `${Math.min(100, sdProgress.percent)}%` }
                          : undefined
                      }
                    />
                  </div>
                  <span className="ide-inspector__hint">{sdProgressText}</span>
                </div>
              )}
              <div className="ide-sdcard__path">{sdPath}</div>
              {browserSdTransferAvailable && (
                <div className="ide-sdcard__transfer">
                  <p className="ide-inspector__hint">{t("sdTransferDescription")}</p>
                  <div className="ide-sdcard__actions">
                    <button
                      type="button"
                      className="pds-btn ide-sdcard__action"
                      disabled={sdLockedBySession || sdBusy !== "idle"}
                      onClick={() => void downloadSdImage()}
                    >
                      {t("sdButtonDownloadBackup")}
                    </button>
                    <button
                      type="button"
                      className="pds-btn ide-sdcard__action"
                      disabled={sdLockedBySession || sdBusy !== "idle"}
                      onClick={() => {
                        if (sdImageInputRef.current) sdImageInputRef.current.value = "";
                        sdImageInputRef.current?.click();
                      }}
                    >
                      {t("sdButtonImportBackup")}
                    </button>
                  </div>
                  <input
                    ref={sdImageInputRef}
                    className="ide-sdcard__file-input"
                    type="file"
                    accept=".img,application/octet-stream"
                    onChange={(event) => setPendingSdImage(event.currentTarget.files?.[0] ?? null)}
                  />
                  {pendingSdImage && !sdLockedBySession && (
                    <div role="group" aria-label={t("sdButtonImportBackup")} className="ide-sdcard__confirm-box">
                      <p className="ide-inspector__hint">{t("sdImportConfirm")}</p>
                      <p className="ide-inspector__hint">{pendingSdImage.name}</p>
                      <div className="ide-sdcard__actions">
                        <button
                          type="button"
                          className="pds-btn ide-sdcard__action"
                          onClick={() => void importSdImage(pendingSdImage)}
                        >
                          {t("sdButtonImportBackup")}
                        </button>
                        <button
                          type="button"
                          className="pds-btn ide-sdcard__action"
                          onClick={() => {
                            setPendingSdImage(null);
                            if (sdImageInputRef.current) sdImageInputRef.current.value = "";
                          }}
                        >
                          {t("sdButtonCancelImport")}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              <div className="ide-sdcard__actions">
                <button
                  type="button"
                  className="pds-btn ide-sdcard__action"
                  disabled={sdLockedBySession || sdBusy !== "idle" || sdPath === "/"}
                  onClick={openSdParent}
                >
                  {t("sdButtonUp")}
                </button>
                <button
                  type="button"
                  className="pds-btn ide-sdcard__action"
                  disabled={sdLockedBySession || sdBusy !== "idle"}
                  onClick={() => void refreshSdDirectory(sdPath)}
                >
                  {t("sdButtonRefresh")}
                </button>
              </div>
              <div
                className={sdDropActive ? "ide-sdcard__dropzone ide-sdcard__dropzone--active" : "ide-sdcard__dropzone"}
                onDragEnter={(event) => {
                  event.preventDefault();
                  if (!sdLockedBySession) setSdDropActive(true);
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  if (!sdLockedBySession) setSdDropActive(true);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setSdDropActive(false);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setSdDropActive(false);
                  if (!sdLockedBySession) void importSdFiles(event.dataTransfer.files, false);
                }}
              >
                <strong>{t("sdDropTitle")}</strong>
                <span>{t("sdDropHint")}</span>
                <div className="ide-sdcard__actions">
                  <button
                    type="button"
                    className="pds-btn ide-sdcard__action"
                    disabled={sdLockedBySession || sdBusy !== "idle"}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {t("sdButtonImportFiles")}
                  </button>
                  <button
                    type="button"
                    className="pds-btn ide-sdcard__action"
                    disabled={sdLockedBySession || sdBusy !== "idle"}
                    onClick={() => folderInputRef.current?.click()}
                  >
                    {t("sdButtonImportFolder")}
                  </button>
                </div>
              </div>
              <input
                ref={fileInputRef}
                className="ide-sdcard__file-input"
                type="file"
                multiple
                onChange={(event) => void importSdFiles(event.currentTarget.files, false)}
              />
              <input
                ref={folderInputRef}
                className="ide-sdcard__file-input"
                type="file"
                multiple
                {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
                onChange={(event) => void importSdFiles(event.currentTarget.files, true)}
              />
              <div className="ide-sdcard__new-folder">
                <input
                  className="pds-input ide-sdcard__folder-input"
                  value={newFolderName}
                  disabled={sdLockedBySession || sdBusy !== "idle"}
                  placeholder={t("sdNewFolderPlaceholder")}
                  onChange={(event) => setNewFolderName(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      void createSdFolder();
                    }
                  }}
                />
                <button
                  type="button"
                  className="pds-btn ide-sdcard__create-btn"
                  disabled={sdLockedBySession || sdBusy !== "idle" || newFolderName.trim().length === 0}
                  onClick={() => void createSdFolder()}
                >
                  {t("sdButtonCreateFolder")}
                </button>
              </div>
              <div className="ide-sdcard__toolbar">
                <label className="ide-sdcard__system-toggle">
                  <input
                    type="checkbox"
                    checked={showSystemSdFiles}
                    onChange={(event) => setShowSystemSdFiles(event.currentTarget.checked)}
                  />
                  <span>{t("sdShowSystemFiles")}</span>
                </label>
              </div>
              {pendingDeleteSdEntry && !sdLockedBySession && (
                <div className="ide-sdcard__confirm-box" role="alertdialog" aria-label={t("sdDeleteSystemConfirm")}>
                  <p className="ide-inspector__hint">
                    {t("sdDeleteSystemConfirm")}: <strong>{pendingDeleteSdEntry.name}</strong>?
                  </p>
                  <div className="ide-sdcard__actions">
                    <button
                      type="button"
                      className="pds-btn pds-btn--danger ide-sdcard__action"
                      onClick={() => void deleteSdEntry(pendingDeleteSdEntry)}
                    >
                      {t("sdButtonConfirmDelete")}
                    </button>
                    <button
                      type="button"
                      className="pds-btn ide-sdcard__action"
                      onClick={() => setPendingDeleteSdEntry(null)}
                    >
                      {t("sdButtonCancelDelete")}
                    </button>
                  </div>
                </div>
              )}
              <div className="ide-sdcard__list" aria-label={t("sdCardTitle")}>
                {sdBusy !== "idle" && sdEntries.length === 0 ? (
                  <span className="ide-inspector__hint ide-sdcard__loading-note">{t("sdBusy")}</span>
                ) : visibleSdEntries.length === 0 ? (
                  <span className="ide-inspector__hint">{t("sdEmpty")}</span>
                ) : (
                  visibleSdEntries.map((entry) => {
                    const isSystem = isSystemSdEntry(entry);
                    return (
                      <div key={entry.path} className="ide-sdcard__entry">
                        <button
                          type="button"
                          className="ide-sdcard__entry-name"
                          disabled={sdLockedBySession || sdBusy !== "idle"}
                          onClick={() =>
                            entry.kind === "directory" ? openSdDirectory(entry.path) : void downloadSdFile(entry)
                          }
                        >
                          <span className="ide-sdcard__entry-kind">
                            {entry.kind === "directory" ? t("sdEntryDir") : t("sdEntryFile")}
                          </span>
                          <span className="ide-sdcard__entry-label">{entry.name}</span>
                          {isSystem ? <span className="ide-sdcard__sys-badge">{t("sdSystemBadge")}</span> : null}
                          {entry.kind === "file" ? (
                            <span className="ide-sdcard__entry-size">{formatByteSize(entry.size)}</span>
                          ) : null}
                        </button>
                        <button
                          type="button"
                          className="pds-btn pds-btn--ghost pds-btn--icon ide-sdcard__delete"
                          title={t("sdButtonDelete")}
                          aria-label={`${t("sdButtonDelete")} ${entry.name}`}
                          disabled={sdLockedBySession || sdBusy !== "idle"}
                          onClick={() => requestDeleteSdEntry(entry)}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
              {sdMessage ? (
                <p className="ide-inspector__hint ide-sdcard__status" role="status" aria-live="polite">
                  {sdMessage}
                </p>
              ) : null}
              {sdLockedBySession ? <p className="ide-inspector__hint">{t("sdLockedWhileRunning")}</p> : null}
            </section>
          )}
        </aside>
      </div>

      <footer className="pds-statusbar ide-statusbar">
        <span className="pds-statusbar__item">
          <span
            className={running ? "ide-statusbar__dot ide-statusbar__dot--on" : "ide-statusbar__dot"}
            aria-hidden="true"
          />
          <span title={statusText} data-status-raw={effectiveStatus.raw}>
            {statusLabel}
          </span>
        </span>
        <span className="pds-statusbar__item">
          {t("statusSdLabel")}: {sdDisplayRoot}
        </span>
        <div ref={locationControlRef} className="ide-statusbar__location-wrap">
          <button
            type="button"
            className="pds-statusbar__item ide-statusbar__location-btn"
            data-simulated-location="London"
            aria-expanded={locationPopoverOpen}
            aria-haspopup="dialog"
            aria-label={t("simulatedLocationInspectAria")}
            title="Europe/London · 51.5074, -0.1278"
            onClick={() => setLocationPopoverOpen((open) => !open)}
          >
            <span>
              {t("simulatedLocationLabel")}: {t("simulatedCityLondon")}
            </span>
            <span className="ide-statusbar__location-caret" aria-hidden="true">
              {locationPopoverOpen ? "▴" : "▾"}
            </span>
          </button>
          {locationPopoverOpen && (
            <div className="ide-location-popover" role="dialog" aria-label={t("simulatedLocationPopoverTitle")}>
              <div className="ide-location-popover__head">
                <strong>{t("simulatedLocationPopoverTitle")}</strong>
                <span className="ide-inspector__badge">{t("simulatedLocationFixedBadge")}</span>
              </div>
              <dl className="pds-kv ide-location-popover__kv">
                <dt>{t("simulatedLocationLabel")}</dt>
                <dd>{t("simulatedCityLondon")}</dd>
                <dt>{t("simulatedLocationTzLabel")}</dt>
                <dd>Europe/London</dd>
                <dt>{t("simulatedLocationCoordsLabel")}</dt>
                <dd>51.5074° N, 0.1278° W</dd>
                <dt>{t("simulatedLocationClockLabel")}</dt>
                <dd>{t("simulatedLocationClockValue")}</dd>
              </dl>
              <p className="ide-inspector__hint">{t("simulatedLocationPresetNote")}</p>
              <div className="ide-location-popover__foot">
                <button
                  type="button"
                  className="pds-btn ide-bottom__action"
                  onClick={() => setLocationPopoverOpen(false)}
                >
                  {t("buttonClose")}
                </button>
              </div>
            </div>
          )}
        </div>
        <span className="pds-statusbar__item ide-statusbar__keys" title={inputHintsText}>
          {t("statusKeysLabel")}: {inputHintsText}
        </span>
      </footer>
    </div>
  );
}

function DeviceIcon() {
  return (
    <svg className="pds-icon" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="7" y="3" width="10" height="18" rx="2" />
      <path d="M11 18h2" />
    </svg>
  );
}

function TerminalIcon() {
  return (
    <svg className="pds-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 6l5 5-5 5" />
      <path d="M13 17h7" />
    </svg>
  );
}

function MenuIcon() {
  return (
    <svg className="pds-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 7h16" />
      <path d="M4 12h16" />
      <path d="M4 17h16" />
    </svg>
  );
}
