import { useEffect, useRef, useCallback, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { SimulatorFramebufferEvent, SimulatorHostBridge } from "../simulatorBridge";
import { getSimulatorBoardVisual, type SimulatorBoard } from "../boards";
import { boardSupportsTouch, localizeHardwareKeyLabel } from "../boardInputHints";
import { getPhysicalControls } from "../boardPhysicalControls";
import type { SimulatorLocale } from "../i18n";
import { PhysicalDeviceKey } from "./PhysicalDeviceKey";
import { snappedPanelCssSize } from "../panelScale";

const TOUCH_DOWN = 1;
const TOUCH_MOVE = 2;
const TOUCH_UP = 3;
const MAX_TOUCHES = 2;

function decodeBase64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

export function rotate90CW(src: Uint8Array, srcW: number, srcH: number): Uint8Array {
  const dst = new Uint8Array(src.length);
  const dstW = srcH;
  // src(x, y) -> dst(srcH - 1 - y, x)
  // Or: dst(dx, dy) -> src(dy, srcH - 1 - dx)
  for (let dy = 0; dy < srcW; dy++) {
    for (let dx = 0; dx < dstW; dx++) {
      const sx = dy;
      const sy = srcH - 1 - dx;
      const srcIdx = (sy * srcW + sx) * 4;
      const dstIdx = (dy * dstW + dx) * 4;
      dst[dstIdx] = src[srcIdx];
      dst[dstIdx + 1] = src[srcIdx + 1];
      dst[dstIdx + 2] = src[srcIdx + 2];
      dst[dstIdx + 3] = src[srcIdx + 3];
    }
  }
  return dst;
}

export function shouldRotate90Clockwise(
  frame: { width: number; height: number },
  board: Pick<SimulatorBoard, "outputWidth" | "outputHeight">,
): boolean {
  if (board.outputWidth === frame.width && board.outputHeight === frame.height) {
    return false;
  }
  return board.outputWidth === frame.height && board.outputHeight === frame.width;
}

export function transformFramebuffer(bytes: Uint8Array, width: number, height: number, board: SimulatorBoard): Uint8Array | null {
  if (board.outputWidth === width && board.outputHeight === height) {
    return bytes;
  }
  if (shouldRotate90Clockwise({ width, height }, board)) {
    return rotate90CW(bytes, width, height);
  }
  return null;
}

/**
 * E-ink panel canvas. Subscribes to the host bridge framebuffer stream and
 * blits RGBA8888 pixel data sent by the QEMU SSD1677 virtual peripheral.
 * Mouse events on the canvas surface are converted to FT6336U panel
 * coordinates and sent through the host bridge touch injector.
 *
 * The native host IPC layer decodes the 1bpp wire format to RGBA before
 * emitting framebuffer payloads; this component just blits.
 */
type PanelCanvasProps = {
  ariaLabel: string;
  hostBridge: Pick<SimulatorHostBridge, "injectButton" | "injectTouch" | "subscribeFramebuffer">;
  board: SimulatorBoard;
  displayScale: 0 | 1 | 2;
  locale?: SimulatorLocale;
  screenOverlay?: ReactNode;
  onFrameRendered?: () => void;
  onReset?: () => void;
};

type PanelShellStyle = CSSProperties & {
  "--panel-canvas-width"?: string;
  "--panel-canvas-height"?: string;
  "--panel-accent"?: string;
  "--panel-thickness"?: string;
  "--panel-screen-width-ratio"?: string;
  "--panel-screen-height-ratio"?: string;
  "--panel-shell-width"?: string;
  "--panel-shell-height"?: string;
};

export function PanelCanvas({
  ariaLabel,
  hostBridge,
  board,
  displayScale,
  locale = "en",
  screenOverlay,
  onFrameRendered,
  onReset,
}: PanelCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trackingRef = useRef(new Map<number, { fingerId: number; x: number; y: number }>());
  const onFrameRenderedRef = useRef(onFrameRendered);
  onFrameRenderedRef.current = onFrameRendered;
  const touchEnabled = boardSupportsTouch(board);
  const visual = getSimulatorBoardVisual(board.id);
  const isLandscape = board.outputWidth > board.outputHeight;
  const physicalWidth = visual.physicalSizeMm
    ? (isLandscape
        ? Math.max(visual.physicalSizeMm.width, visual.physicalSizeMm.height)
        : Math.min(visual.physicalSizeMm.width, visual.physicalSizeMm.height))
    : board.outputWidth;
  const physicalHeight = visual.physicalSizeMm
    ? (isLandscape
        ? Math.min(visual.physicalSizeMm.width, visual.physicalSizeMm.height)
        : Math.max(visual.physicalSizeMm.width, visual.physicalSizeMm.height))
    : board.outputHeight;
  const physicalAspect = visual.physicalSizeMm
    ? `${physicalWidth} / ${physicalHeight}`
    : `${board.outputWidth + 26} / ${board.outputHeight + 32}`;
  const screenDiagonalMm = visual.screenInches ? visual.screenInches * 25.4 : null;
  const screenAspect = board.outputWidth / board.outputHeight;
  const screenHeightMm = screenDiagonalMm ? screenDiagonalMm / Math.sqrt(1 + screenAspect * screenAspect) : null;
  const screenWidthMm = screenHeightMm ? screenHeightMm * screenAspect : null;
  const screenWidthRatio = visual.physicalSizeMm && screenWidthMm ? screenWidthMm / physicalWidth : null;
  const screenHeightRatio = visual.physicalSizeMm && screenHeightMm ? screenHeightMm / physicalHeight : null;
  const fixedShellWidth = displayScale > 0 && screenWidthRatio
    ? (board.outputWidth * displayScale) / screenWidthRatio
    : null;
  const fixedShellHeight = displayScale > 0 && screenHeightRatio
    ? (board.outputHeight * displayScale) / screenHeightRatio
    : null;
  const shellStyle: PanelShellStyle = {
    aspectRatio: physicalAspect,
    "--panel-accent": visual.accent,
    ...(isLandscape && displayScale === 0
      ? { width: "min(100%, 760px)", height: "auto" }
      : {}),
    ...(visual.physicalSizeMm
      ? { "--panel-thickness": `${visual.physicalSizeMm.thickness}px` }
      : {}),
    ...(screenWidthRatio && screenHeightRatio
      ? {
          "--panel-screen-width-ratio": screenWidthRatio.toFixed(5),
          "--panel-screen-height-ratio": screenHeightRatio.toFixed(5),
        }
      : {}),
    ...(displayScale > 0
      ? {
          "--panel-canvas-width": `${board.outputWidth * displayScale}px`,
          "--panel-canvas-height": `${board.outputHeight * displayScale}px`,
          ...(fixedShellWidth && fixedShellHeight
            ? {
                "--panel-shell-width": `${fixedShellWidth.toFixed(2)}px`,
                "--panel-shell-height": `${fixedShellHeight.toFixed(2)}px`,
              }
            : {}),
        }
      : {}),
  };
  const shellClassName = [
    "panel-shell",
    `panel-shell--${visual.family}`,
    `panel-shell--finish-${visual.finish}`,
    displayScale > 0 ? "panel-shell--fixed-scale" : "",
  ].filter(Boolean).join(" ");

  // Subscribe to framebuffer events.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const handleFramebuffer = (payload: SimulatorFramebufferEvent) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      const { width, height, rgba_b64 } = payload;
      if (width !== board.framebufferWidth || height !== board.framebufferHeight) {
        // eslint-disable-next-line no-console
        console.warn(
          `framebuffer event with unexpected size ${width}x${height}, expected ${board.framebufferWidth}x${board.framebufferHeight}`,
        );
        return;
      }
      const bytes = decodeBase64ToUint8(rgba_b64);
      if (bytes.length !== width * height * 4) {
        // eslint-disable-next-line no-console
        console.warn(
          `framebuffer event payload ${bytes.length} bytes, expected ${width * height * 4}`,
        );
        return;
      }

      ctx.imageSmoothingEnabled = false;
      const outBytes = transformFramebuffer(bytes, width, height, board);
      if (!outBytes) {
        // eslint-disable-next-line no-console
        console.warn(
          `framebuffer transform unsupported for raw ${width}x${height} -> output ${board.outputWidth}x${board.outputHeight}`,
        );
        return;
      }

      const image = new ImageData(
        new Uint8ClampedArray(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength),
        board.outputWidth,
        board.outputHeight,
      );
      ctx.putImageData(image, 0, 0);
      onFrameRenderedRef.current?.();
    };

    (async () => {
      try {
        const nextUnlisten = await hostBridge.subscribeFramebuffer(handleFramebuffer);
        if (disposed) {
          nextUnlisten();
          return;
        }
        unlisten = nextUnlisten;
      } catch {
        unlisten = null;
      }
    })();
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [board, hostBridge]);

  // Present the panel the way the physical e-ink does. When the fluid layout lands near an integer
  // device-pixel multiple (a Retina display showing the 480x800 panel at about 240 CSS px) the canvas snaps to
  // exactly that size so every panel pixel maps to whole screen pixels and stays crisp; any other ratio is
  // filtered, because nearest-neighbour CSS scaling drops or doubles whole columns and 1-bit text turns jagged.
  useEffect(() => {
    const canvas = canvasRef.current;
    const frame = canvas?.parentElement;
    if (!canvas || !frame) return;
    const apply = () => {
      const dpr = window.devicePixelRatio || 1;
      const snapped = displayScale === 0 ? snappedPanelCssSize(frame.getBoundingClientRect(), board, dpr) : null;
      canvas.style.width = snapped ? `${snapped.width}px` : "";
      canvas.style.height = snapped ? `${snapped.height}px` : "";
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const integer = (value: number) => Math.round(value) >= 1 && Math.abs(value - Math.round(value)) < 0.01;
      const crisp = integer((rect.width * dpr) / board.outputWidth) && integer((rect.height * dpr) / board.outputHeight);
      canvas.style.imageRendering = crisp ? "pixelated" : "auto";
    };
    apply();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(apply) : null;
    observer?.observe(frame);
    window.addEventListener("resize", apply);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", apply);
    };
  }, [board, displayScale]);

  // Initialize canvas with all-white (matches panel power-on state).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, board.outputWidth, board.outputHeight);
    ctx.strokeStyle = "#888";
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, board.outputWidth - 1, board.outputHeight - 1);
  }, [board]);

  // Convert pointer event to firmware logical coordinates accounting for any
  // CSS scaling. The canvas's intrinsic size is the board's panel size but the
  // displayed size may be smaller on a constrained window.
  const eventToPanelXY = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      const px = Math.max(0, Math.min(canvas.width - 1, Math.round((e.clientX - rect.left) * scaleX)));
      const py = Math.max(0, Math.min(canvas.height - 1, Math.round((e.clientY - rect.top) * scaleY)));

      return { x: px, y: py };
    },
    [],
  );

  const sendTouch = useCallback(
    async (action: number, x: number, y: number, fingerId: number) => {
      try {
        await hostBridge.injectTouch({ action, x, y, fingerId });
      } catch (e) {
        // Inject failures during simulator-not-running are expected; ignore.
        // eslint-disable-next-line no-console
        console.debug("inject_touch failed:", e);
      }
    },
    [hostBridge],
  );

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!touchEnabled) return;
    if (trackingRef.current.has(e.pointerId) || trackingRef.current.size >= MAX_TOUCHES) return;
    const xy = eventToPanelXY(e);
    if (!xy) return;
    const usedIds = new Set(Array.from(trackingRef.current.values(), (touch) => touch.fingerId));
    const fingerId = usedIds.has(0) ? 1 : 0;
    trackingRef.current.set(e.pointerId, { fingerId, ...xy });
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
    void sendTouch(TOUCH_DOWN, xy.x, xy.y, fingerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const tracked = trackingRef.current.get(e.pointerId);
    if (!tracked) return;
    const xy = eventToPanelXY(e);
    if (!xy || (xy.x === tracked.x && xy.y === tracked.y)) return;
    trackingRef.current.set(e.pointerId, { fingerId: tracked.fingerId, ...xy });
    e.preventDefault();
    void sendTouch(TOUCH_MOVE, xy.x, xy.y, tracked.fingerId);
  };
  const endPointer = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const tracked = trackingRef.current.get(e.pointerId);
    if (!tracked) return;
    trackingRef.current.delete(e.pointerId);
    const xy = eventToPanelXY(e) ?? tracked;
    e.preventDefault();
    void sendTouch(TOUCH_UP, xy.x, xy.y, tracked.fingerId);
  };

  const setHardwareKey = (buttonId: number, pressed: boolean) => {
    void hostBridge.injectButton(buttonId, pressed).catch(() => false);
  };

  const calibratedControls = getPhysicalControls(board);
  const physicalControls = board.keyMap.map(key => ({
    key: `key-${key.id}`, label:key.label, buttonId:key.id, reset:false,
  }));

  return (
    <div
      className={shellClassName}
      aria-label={ariaLabel}
      style={shellStyle}
      data-board={board.id}
      data-button-side={visual.buttonSide}
      data-physical-size={visual.physicalSizeMm
        ? `${visual.physicalSizeMm.width}×${visual.physicalSizeMm.height}×${visual.physicalSizeMm.thickness}mm`
        : undefined}
    >
      {visual.hangingEar ? (
        <svg className="panel-hanging-ear" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false">
          <path className="panel-hanging-ear__neck" d="M32 0H68V24H32Z" />
          <circle className="panel-hanging-ear__ring" cx="50" cy="54" r="36" />
        </svg>
      ) : null}
      {visual.family === "t5s3" ? <span className="panel-front-home-ring" aria-hidden="true" /> : null}
      <span className="panel-device-mark" aria-hidden="true">{visual.modelLabel}</span>
      <div className="panel-screen-frame">
        <canvas
          ref={canvasRef}
          width={board.outputWidth}
          height={board.outputHeight}
          className={touchEnabled ? "panel-canvas" : "panel-canvas panel-canvas--no-touch"}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
        />
        {screenOverlay}
      </div>
      <div className="panel-physical-keys" aria-label="Physical device keys">
        {calibratedControls ? calibratedControls.map(control => (
          <PhysicalDeviceKey key={`${board.id}:${control.name}`} control={control}
            injectButton={hostBridge.injectButton} onReset={onReset}/>
        )) : physicalControls.map((control, index) => {
          const localizedLabel = localizeHardwareKeyLabel(control.label, locale);
          const keyCount = physicalControls.length;
          const topPercent = keyCount <= 1
            ? 42
            : keyCount <= 3
              ? 26 + index * 14
              : 14 + (index * 70) / Math.max(1, keyCount - 1);
          const shortcutHint = `${localizedLabel} (${index + 1})`;
          return (
          <button
            key={control.key}
            type="button"
            className={control.reset ? "panel-physical-key panel-physical-key--reset" : "panel-physical-key"}
            style={{ "--panel-key-index": index, top: `${topPercent.toFixed(1)}%` } as CSSProperties}
            aria-label={localizedLabel}
            title={shortcutHint}
            disabled={control.reset && !onReset}
            onPointerDown={(event) => {
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              if (control.reset) {
                onReset?.();
              } else if (control.buttonId !== undefined) {
                setHardwareKey(control.buttonId, true);
              }
            }}
            onPointerUp={(event) => {
              event.preventDefault();
              if (!control.reset && control.buttonId !== undefined) {
                setHardwareKey(control.buttonId, false);
              }
            }}
            onPointerCancel={() => {
              if (!control.reset && control.buttonId !== undefined) {
                setHardwareKey(control.buttonId, false);
              }
            }}
            onPointerLeave={() => {
              if (!control.reset && control.buttonId !== undefined) {
                setHardwareKey(control.buttonId, false);
              }
            }}
          >
            <span className="panel-physical-key__label">{localizedLabel}</span>
          </button>
          );
        })}
      </div>
      {visual.ports?.length ? (
        <div className="panel-edge-ports" aria-hidden="true">
          {visual.ports.slice(0, 2).map((port) => (
            <span key={port} className="panel-edge-port" title={port} data-port={port}>
              <span>{port}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
