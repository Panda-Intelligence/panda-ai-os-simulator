import { browserSimulatorRuntimeHost } from "./browserSimulatorRuntime";
import { createSimulatedLocation } from "./simulatorLocation";

export type PosDevBuild = {
  schemaVersion: 1;
  revision: number;
  appId: string;
  version: string;
  packageDigest: string;
  packageUrl: string;
  board: string;
};

type PosConsoleResult = {
  schemaVersion: 1;
  requestId: string;
  operation: string;
  state: string;
  ok: boolean;
  terminal?: boolean;
  error?: string;
  appId?: string;
  version?: string;
  packageDigest?: string;
  capabilities?: { install?: boolean; open?: boolean };
};

export type PosDevHost = {
  subscribeSerialLog(handler: (line: string) => void): Promise<() => void>;
  subscribeSimulatorError(handler: (line: string) => void): Promise<() => void>;
  sendSerialLine(line: string): Promise<void>;
  stopSim(): Promise<string>;
  startSim(board: string, firmware: string, location: ReturnType<typeof createSimulatedLocation>): Promise<string>;
  chooseFirmware(board: string): Promise<string | undefined>;
  stageStudioPackage(board: string, path: string, bytes: Uint8Array): Promise<void>;
};

const pause = (milliseconds: number) => new Promise<void>((complete) => setTimeout(complete, milliseconds));
let requestSequence = 0;
const SUSPENDED_MS = 5000;
const MAX_WAIT_FACTOR = 5;

export type PosRuntimePhase = "boot" | "install" | "open" | "start";

// contract: progress restarts the idle window, repeated identical status does not, and the overall cap always applies.
export function createPosProgressDeadline(timeoutMs: number, now: () => number = Date.now) {
  const started = now();
  let progressed = started;
  let seen = started;
  let suspended = 0;
  const observe = () => {
    const current = now();
    if (current - seen > SUSPENDED_MS) {
      suspended += current - seen;
      progressed += current - seen;
    }
    seen = current;
    return current;
  };
  return {
    progress() { progressed = observe(); },
    remaining() {
      const current = observe();
      return Math.min(progressed + timeoutMs, started + suspended + timeoutMs * MAX_WAIT_FACTOR) - current;
    },
  };
}

// 请求只有在固件返回相同 requestId 的实际响应后才完成；发送成功不等于安装成功。
export function createPosConsoleClient(host: Pick<PosDevHost, "subscribeSerialLog" | "sendSerialLine">, timeoutMs = 180000, signal?: AbortSignal) {
  return async (operation: "capabilities" | "install" | "open", argument?: string, requestStarted?: (requestId: string) => void): Promise<PosConsoleResult> => {
    const nextRequestId = () => `pos_${Date.now().toString(36)}_${(++requestSequence).toString(36)}`;
    let requestId = nextRequestId();
    let buffered = "";
    let latest: PosConsoleResult | undefined;
    let terminalResult: PosConsoleResult | undefined;
    let generation = 0;
    let lastState = "";
    const deadline = createPosProgressDeadline(timeoutMs);
    const unlisten = await host.subscribeSerialLog((chunk) => {
      buffered += chunk;
      if (buffered.length > 65536) buffered = buffered.slice(-32768);
      const lines = buffered.split(/\r?\n/);
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.includes("POS_APP:") && line.trim() && (latest || operation === "capabilities")) deadline.progress();
        const prefix = `POS_APP:${requestId}:`;
        for (let position = line.indexOf(prefix); position >= 0; position = line.indexOf(prefix, position + prefix.length)) {
          try {
            const result = JSON.parse(line.slice(position + prefix.length)) as PosConsoleResult;
            if (result.schemaVersion !== 1 || result.requestId !== requestId || typeof result.ok !== "boolean"
              || typeof result.terminal !== "boolean" || ![operation, "status", "request"].includes(result.operation)
              || (result.error !== undefined && typeof result.error !== "string")) continue;
            const completed = result.operation === operation && result.state === "completed" && result.ok === true;
            const refused = result.ok === false && (result.state === "failed"
              || (result.operation === "capabilities" && result.state === "completed"));
            const terminal = result.terminal === true && (completed || refused);
            const progress = result.operation === operation && result.terminal === false && result.ok === true
              && (result.state === "queued" || result.state === "running");
            if (!terminal && !progress) continue;
            // 来宾启动时可能一次排出多条旧 status；已确认的实际终态不能被其覆盖。
            if ((result.operation === operation || result.operation === "request") && terminal) {
              terminalResult ??= result;
            }
            latest = result;
            generation++;
            const { requestId: _requestId, ...reported } = result;
            const state = JSON.stringify(reported);
            if (state !== lastState) { lastState = state; deadline.progress(); }
          } catch { /* 控制台其他输出不能冒充完成响应。 */ }
        }
      }
    });
    try {
      if (signal?.aborted) throw new Error("pos_runtime_cancelled");
      requestStarted?.(requestId);
      let sent = false;
      let retryDelayMs = 200;
      let lastRefusal: string | undefined;
      while (deadline.remaining() > 0) {
        if (signal?.aborted) throw new Error("pos_runtime_cancelled");
        const before = generation;
        try {
          await host.sendSerialLine(sent && operation !== "capabilities" ? `CMD:POS_APP:${requestId}:status` : `CMD:POS_APP:${requestId}:${operation}${argument ? ":" + argument : ""}`);
          sent = true;
        } catch (error) {
          if (deadline.remaining() <= 1000) throw error;
        }
        if (signal?.aborted) throw new Error("pos_runtime_cancelled");
        const replyDeadline = Date.now() + Math.min(deadline.remaining(), 1000);
        while (generation === before && Date.now() < replyDeadline) {
          if (signal?.aborted) throw new Error("pos_runtime_cancelled");
          await pause(25);
        }
        const result = (terminalResult ?? latest) as PosConsoleResult | undefined;
        if (!result) continue;
        if (!result.ok) {
          if (result.operation === operation && result.terminal === true && result.state === "failed"
            && (result.error === "worker_busy" || result.error === "busy")) {
            // 固件明确拒绝入队时才换请求 ID 重试；ACK 不明的已发送操作只查询原 ID。
            lastRefusal = result.error;
            const retryAt = Date.now() + Math.min(deadline.remaining(), retryDelayMs);
            while (Date.now() < retryAt) {
              if (signal?.aborted) throw new Error("pos_runtime_cancelled");
              await pause(Math.min(25, retryAt - Date.now()));
            }
            requestId = nextRequestId();
            requestStarted?.(requestId);
            latest = undefined;
            terminalResult = undefined;
            sent = false;
            retryDelayMs = Math.min(retryDelayMs * 2, 1000);
            continue;
          }
          if (result.error === "request_not_found") { sent = false; latest = undefined; continue; }
          throw new Error(result.error ?? `pos_runtime_${operation}_failed`);
        }
        if (result.operation !== operation) continue;
        if (result.terminal === true) {
          if (result.state === "failed") throw new Error(result.error ?? `pos_runtime_${operation}_failed`);
          return result;
        }
        await pause(100);
      }
      throw new Error(`pos_runtime_${operation}_timeout${lastRefusal ? ": " + lastRefusal : ""}`);
    } finally { unlisten(); }
  };
}

export function isPosDevBuild(value: unknown): value is PosDevBuild {
  if (!value || typeof value !== "object") return false;
  const build = value as Partial<PosDevBuild>;
  return build.schemaVersion === 1 && Number.isSafeInteger(build.revision) && (build.revision ?? 0) > 0
    && typeof build.appId === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{1,127}$/.test(build.appId)
    && typeof build.version === "string" && typeof build.board === "string"
    && typeof build.packageDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(build.packageDigest)
    && typeof build.packageUrl === "string" && /^\/__pos\/package\/\d+\.pap$/.test(build.packageUrl);
}

export type PreparedPosDevBuild = { build: PosDevBuild; bytes: Uint8Array; firmware: string; openRequestId: string };

export type PosRuntimeIdentity = { requestId: string; appId: string; version: string; packageDigest: string };

export async function createPosRuntimeHealthMonitor(
  host: Pick<PosDevHost, "subscribeSerialLog">,
  changed: (result: PosConsoleResult) => void,
) {
  let expected: PosRuntimeIdentity | undefined;
  let observed: PosConsoleResult | undefined;
  let watching = false;
  let buffered = "";
  let disposed = false;
  const recent = new Map<string, PosConsoleResult>();
  const waiting = new Set<(result?: PosConsoleResult, error?: Error) => void>();
  const key = (value: Pick<PosConsoleResult, "requestId" | "appId" | "version" | "packageDigest">) =>
    JSON.stringify([value.requestId, value.appId, value.version, value.packageDigest]);
  const select = (value: PosRuntimeIdentity) => {
    if (!expected || key(expected) !== key(value)) observed = recent.get(key(value));
    expected = value;
  };
  const deliver = (result: PosConsoleResult) => {
    if (expected && key(result) === key(expected)) {
      observed = result;
      if (watching) changed(result);
    }
    for (const accept of waiting) accept(result);
  };
  const unlisten = await host.subscribeSerialLog((chunk) => {
    if (disposed) return;
    buffered += chunk;
    if (buffered.length > 65536) buffered = buffered.slice(-32768);
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      // 串口输出可能夹有上一条消息的残缺前缀；继续寻找完整且身份一致的信封。
      for (let start = line.indexOf("POS_APP:"); start >= 0; start = line.indexOf("POS_APP:", start + 8)) {
        const jsonStart = line.indexOf(":", start + 8);
        if (jsonStart < 0) break;
        const requestId = line.slice(start + 8, jsonStart);
        try {
          const result = JSON.parse(line.slice(jsonStart + 1)) as PosConsoleResult;
          if (result.schemaVersion !== 1 || result.operation !== "runtime" || !requestId || result.requestId !== requestId
            || typeof result.appId !== "string" || typeof result.version !== "string" || typeof result.packageDigest !== "string"
            || (result.error !== undefined && typeof result.error !== "string")) continue;
          const running = result.state === "running" && result.ok === true && result.terminal === false;
          const terminal = result.terminal === true && ((result.state === "failed" && result.ok === false)
            || (result.state === "stopped" && result.ok === true));
          if (!running && !terminal) continue;
          const identity = key(result);
          if (recent.get(identity)?.terminal === true
            || (expected && key(expected) === identity && observed?.terminal === true)) continue;
          recent.set(identity, result);
          if (recent.size > 16) recent.delete(recent.keys().next().value!);
          deliver(result);
        } catch { /* 残缺消息和非结构化日志不能改变 Runtime 健康状态。 */ }
      }
    }
  });
  return {
    observe(value: PosRuntimeIdentity) {
      if (disposed) return;
      select(value);
      watching = false;
    },
    watch(value: typeof expected) {
      if (disposed) return;
      watching = !!value;
      if (!value) return;
      select(value);
      if (observed) changed(observed);
    },
    waitForRunning(value: PosRuntimeIdentity, timeoutMs = 180000, signal?: AbortSignal): Promise<PosConsoleResult> {
      select(value);
      return new Promise((resolve, reject) => {
        const finish = (error?: Error, result?: PosConsoleResult) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          waiting.delete(accept);
          if (error) reject(error);
          else resolve(result!);
        };
        const cancel = () => finish(new Error("pos_runtime_cancelled"));
        const accept = (result?: PosConsoleResult, error?: Error) => {
          if (error) finish(error);
          else if (result && key(result) === key(value)) {
            if (result.state === "running") finish(undefined, result);
            else finish(new Error(result.error || `pos_runtime_${result.state}`));
          }
        };
        const expire = (dueAt: number, graceMs: number) => {
          if (Date.now() - dueAt > SUSPENDED_MS) timer = setTimeout(expire, graceMs, Date.now() + graceMs, graceMs);
          else finish(new Error("pos_runtime_running_timeout"));
        };
        let timer = setTimeout(expire, timeoutMs, Date.now() + timeoutMs, SUSPENDED_MS);
        waiting.add(accept);
        signal?.addEventListener("abort", cancel, { once: true });
        if (disposed || signal?.aborted) cancel();
        else accept(observed);
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unlisten();
      for (const accept of waiting) accept(undefined, new Error("pos_runtime_cancelled"));
      recent.clear();
      expected = undefined;
      observed = undefined;
      buffered = "";
    },
  };
}

export async function applyPosDevBuild(build: PosDevBuild, host: PosDevHost, request: typeof fetch = fetch, signal?: AbortSignal, previous?: PreparedPosDevBuild, timeoutMs = 180000, observeRuntime?: (identity: PosRuntimeIdentity) => void): Promise<PreparedPosDevBuild> {
  const response = await request(build.packageUrl, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`pos_package_http_${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return applyPosDevPackage(build, bytes, host, signal, previous, timeoutMs, observeRuntime);
}

// Studio 已持有签名包字节，复用相同的摘要、SD 暂存与真实固件准入链路。
export async function applyPosDevPackage(build: PosDevBuild, bytes: Uint8Array, host: PosDevHost, signal?: AbortSignal, previous?: PreparedPosDevBuild, timeoutMs = 180000, observeRuntime?: (identity: PosRuntimeIdentity) => void, observePhase?: (phase: PosRuntimePhase) => void): Promise<PreparedPosDevBuild> {
  if (!bytes.byteLength || bytes.byteLength > 2 * 1024 * 1024) throw new Error("pos_package_size_invalid");
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (build.packageDigest !== "sha256:" + digest) throw new Error("pos_package_digest_mismatch");
  const firmware = await host.chooseFirmware(build.board);
  if (!firmware) throw new Error("pos_firmware_missing");
  const prepared = { build, bytes, firmware, openRequestId: "" };
  try {
    const opened = await activatePosDevBuild(prepared, host, signal, timeoutMs, observeRuntime, observePhase);
    prepared.openRequestId = opened.requestId;
    return prepared;
  } catch (error) {
    if (previous && !signal?.aborted) {
      try { previous.openRequestId = (await activatePosDevBuild(previous, host, signal, timeoutMs, observeRuntime)).requestId; }
      catch (recoveryError) { throw new Error(`${String(error)}; previous app recovery failed: ${String(recoveryError)}`); }
    }
    throw error;
  }
}

async function activatePosDevBuild(prepared: PreparedPosDevBuild, host: PosDevHost, signal: AbortSignal | undefined, timeoutMs: number, observeRuntime?: (identity: PosRuntimeIdentity) => void, observePhase?: (phase: PosRuntimePhase) => void): Promise<PosConsoleResult> {
  const { build, bytes, firmware } = prepared;
  const path = `/PandaDev/${build.packageDigest.slice("sha256:".length)}.pap`;
  if (signal?.aborted) throw new Error("pos_runtime_cancelled");
  const health = await createPosRuntimeHealthMonitor(host, () => {});
  try {
    observePhase?.("boot");
    await host.stopSim();
    if (signal?.aborted) throw new Error("pos_runtime_cancelled");
    await host.stageStudioPackage(build.board, path, bytes);
    if (signal?.aborted) throw new Error("pos_runtime_cancelled");
    const started = await host.startSim(build.board, firmware, createSimulatedLocation());
    if (signal?.aborted) throw new Error("pos_runtime_cancelled");
    if (started !== "started" && started !== "already_running") throw new Error(started);
    const command = createPosConsoleClient(host, timeoutMs, signal);
    const capabilities = await command("capabilities");
    if (capabilities.capabilities?.install !== true || capabilities.capabilities?.open !== true) throw new Error("pos_runtime_admission_unavailable");
    observePhase?.("install");
    const installed = await command("install", path);
    if (installed.appId !== build.appId || installed.version !== build.version || installed.packageDigest !== build.packageDigest) throw new Error("pos_installed_identity_mismatch");
    observePhase?.("open");
    const opened = await command("open", build.appId, requestId => {
      const identity = { requestId, appId: build.appId, version: build.version, packageDigest: build.packageDigest };
      health.observe(identity);
      observeRuntime?.(identity);
    });
    if (opened.appId !== build.appId || opened.version !== build.version || opened.packageDigest !== build.packageDigest) throw new Error("pos_opened_identity_mismatch");
    observePhase?.("start");
    await health.waitForRunning({ requestId: opened.requestId, appId: build.appId, version: build.version, packageDigest: build.packageDigest }, timeoutMs, signal);
    return opened;
  } finally {
    health.dispose();
  }
}

// 仅由本地 pos dev URL 启用；普通浏览器模拟器不连接开发服务器。
export async function startPosDevBridge(host: PosDevHost = browserSimulatorRuntimeHost, timeoutMs = 180000): Promise<(() => Promise<void>) | undefined> {
  const location = new URL(globalThis.location.href);
  if (location.searchParams.get("posDev") !== "1") return;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(location.hostname)) throw new Error("pos_development_origin_required");
  let disposed = false;
  let pending: PosDevBuild | undefined;
  let active = false;
  let activeTask: Promise<void> = Promise.resolve();
  let activeBuild: PosDevBuild | undefined;
  let appliedRevision = 0;
  let lastRunning: PreparedPosDevBuild | undefined;
  const controller = new AbortController();
  let logBuffer = "";
  let logTimer: ReturnType<typeof setTimeout> | undefined;
  let flushingLog = false;
  const report = async (message: string, revision?: number, status?: "running" | "error" | "stopped") => {
    if (disposed) return;
    await fetch("/__pos/runtime", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision, status, message: message.slice(0, 4096) }), signal: controller.signal,
    }).catch(() => undefined);
  };
  const state = (build: PosDevBuild, running: boolean, error?: string, message?: string) => {
    globalThis.dispatchEvent(new CustomEvent("pos-dev-state", { detail: { board: build.board, running, error, message: message ?? (running ? `pos dev: ${build.appId} (build ${build.revision})` : "pos dev: preparing app") } }));
  };
  const health = await createPosRuntimeHealthMonitor(host, (result) => {
    if (!lastRunning || disposed) return;
    const failed = !result.ok || result.state === "failed";
    const running = result.state === "running" && result.ok;
    const message = failed ? result.error ?? "runtime_error" : running ? `Runtime running ${result.appId}` : `Runtime stopped ${result.appId}`;
    state(lastRunning.build, running, failed ? message : undefined, message);
    void report(message, lastRunning.build.revision, failed ? "error" : running ? "running" : "stopped");
  });
  const watchHealth = (prepared: PreparedPosDevBuild | undefined) => health.watch(prepared ? {
    requestId: prepared.openRequestId, appId: prepared.build.appId, version: prepared.build.version, packageDigest: prepared.build.packageDigest,
  } : undefined);
  const apply = async () => {
    if (active || disposed) return;
    active = true;
    try {
      while (pending && !disposed) {
        const build = pending;
        pending = undefined;
        if (build.revision <= appliedRevision) continue;
        activeBuild = build;
        watchHealth(undefined);
        state(build, false);
        try {
          const prepared = await applyPosDevBuild(build, host, fetch, controller.signal, lastRunning, timeoutMs, health.observe);
          if (disposed) return;
          appliedRevision = build.revision;
          lastRunning = prepared;
          watchHealth(prepared);
        } catch (error) {
          if (disposed) return;
          const message = error instanceof Error ? error.message : String(error);
          state(build, false, message);
          await report(message, build.revision, "error");
          if (lastRunning && !disposed && !message.includes("previous app recovery failed:")) {
            watchHealth(lastRunning);
          }
        }
      }
    } finally { active = false; activeBuild = undefined; }
  };
  const queue = (value: unknown) => {
    if (!isPosDevBuild(value) || value.revision <= appliedRevision) return;
    pending = value;
    if (!active && !disposed) activeTask = apply();
  };
  // UART 可能逐字符输出；批量转发日志，避免每个字符各占一个 HTTP 请求。
  const flushLog = async () => {
    if (flushingLog || disposed) return;
    flushingLog = true;
    try {
      while (logBuffer && !disposed) {
        const message = logBuffer.slice(0, 4096);
        logBuffer = logBuffer.slice(4096);
        await report(message);
      }
    } finally { flushingLog = false; }
  };
  const unlistenLog = await host.subscribeSerialLog((message) => {
    logBuffer += message;
    if (logBuffer.length > 65536) logBuffer = "[pos dev] Earlier serial output omitted\n" + logBuffer.slice(-61440);
    if (logTimer) return;
    logTimer = setTimeout(() => { logTimer = undefined; void flushLog(); }, 100);
  });
  const unlistenError = await host.subscribeSimulatorError((message) => { void report(message, activeBuild?.revision ?? lastRunning?.build.revision, "error"); });
  const events = new EventSource("/__pos/events");
  let disposing: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (disposing) return disposing;
    const build = activeBuild ?? lastRunning?.build;
    disposed = true;
    pending = undefined;
    if (logTimer) clearTimeout(logTimer);
    logBuffer = "";
    controller.abort();
    events.close();
    unlistenLog();
    unlistenError();
    health.dispose();
    disposing = activeTask.catch(() => undefined).then(async () => {
      try {
        await host.stopSim();
        if (build) state(build, false, undefined, `Runtime stopped ${build.appId}`);
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (build) state(build, false, message);
        else globalThis.dispatchEvent(new CustomEvent("pos-dev-state", { detail: { running: false, error: message } }));
        throw error;
      }
    });
    return disposing;
  };
  events.addEventListener("shutdown", () => { void dispose().catch(error => console.error("[pos dev]", error)); });
  events.addEventListener("build", (event) => {
    try { queue(JSON.parse((event as MessageEvent<string>).data)); }
    catch { void report("pos_dev_event_invalid"); }
  });
  events.addEventListener("diagnostic", (event) => {
    try {
      const diagnostic = JSON.parse((event as MessageEvent<string>).data);
      globalThis.dispatchEvent(new CustomEvent("pos-dev-state", { detail: { error: diagnostic.error } }));
    } catch { /* 无效诊断不会改变正在运行的应用。 */ }
  });
  try {
    const response = await fetch("/__pos/state", { signal: controller.signal });
    if (!response.ok) throw new Error(`pos_state_http_${response.status}`);
    queue(await response.json());
  } catch (error) { await report(String(error)); }
  return dispose;
}
