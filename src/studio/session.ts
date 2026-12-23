import { applyPosDevPackage, createPosRuntimeHealthMonitor, type PosDevHost, type PosRuntimeIdentity, type PosRuntimePhase } from "../posDevBridge";
import { emptyStudioRuntimeSnapshot, simulatorBoardForStudio, STUDIO_TEST_DIRECTORIES, type StudioRunRequest, type StudioRuntimeSnapshot, type StudioSdRequest, type StudioTestDirectory, type StudioTestFile } from "./contract";

const SLOW_PHASE_MS = 60000;
// contract: test files leave room for the 16 MiB panda.files reserve plus one installed package.
const TEST_FILE_RESERVE_BYTES = 20 * 1024 * 1024;

export type StudioSimulatorHost = PosDevHost & {
  resetSdImage(board: string): Promise<void>;
  listSdDirectory(board: string, path: string): Promise<{ entries: Array<{ name: string; kind: string; size: number }> }>;
  writeSdFile(board: string, path: string, bytes: Uint8Array, reserveBytes?: number): Promise<void>;
  deleteSdPath(board: string, path: string): Promise<void>;
};

export class StudioSimulatorSession {
  private controller?: AbortController;
  private tail: Promise<void> = Promise.resolve();
  private cleanup: Array<() => void> = [];
  private disposed = false;
  private reportStop?: (message?: string) => void;

  constructor(private host: StudioSimulatorHost, private changed: (runId: string, snapshot: StudioRuntimeSnapshot) => void, private timeoutMs?: number) {}

  run(request: StudioRunRequest): Promise<void> {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.tail = this.tail.catch(() => undefined).then(() => this.activate(request, controller.signal));
    return this.tail;
  }

  async dispose() {
    this.disposed = true;
    await this.stop();
  }

  stop(): Promise<void> {
    this.controller?.abort();
    this.tail = this.tail.catch(() => undefined).then(async () => {
      const report = this.reportStop;
      this.release();
      try {
        await this.host.stopSim();
        report?.();
      } catch (error) {
        report?.(error instanceof Error ? error.message : String(error));
        throw error;
      }
    });
    return this.tail;
  }

  sd(request: StudioSdRequest): Promise<StudioTestFile[]> {
    const board = simulatorBoardForStudio(request.boardId);
    if (!board) return Promise.reject(new Error("simulator_board_unavailable"));
    if (request.action !== "reset") return this.stop().then(() => this.editTestFiles(board, request));
    this.controller?.abort();
    const reset = this.tail.catch(() => undefined).then(async () => {
      const report = this.reportStop;
      this.release();
      await this.host.resetSdImage(board);
      report?.();
      return [];
    });
    this.tail = reset.then(() => undefined, () => undefined);
    return reset;
  }

  private editTestFiles(board: string, request: Exclude<StudioSdRequest, { action: "reset" }>): Promise<StudioTestFile[]> {
    const edit = this.tail.catch(() => undefined).then(async () => {
      if (request.action === "write") {
        await this.host.writeSdFile(board, `${STUDIO_TEST_DIRECTORIES[request.directory]}/${request.name}`, request.bytes, TEST_FILE_RESERVE_BYTES);
      } else if (request.action === "delete") {
        await this.host.deleteSdPath(board, `${STUDIO_TEST_DIRECTORIES[request.directory]}/${request.name}`);
      }
      const present = new Set((await this.host.listSdDirectory(board, "/")).entries.filter(entry => entry.kind === "directory").map(entry => entry.name));
      const files: StudioTestFile[] = [];
      for (const [directory, path] of Object.entries(STUDIO_TEST_DIRECTORIES) as Array<[StudioTestDirectory, string]>) {
        if (!present.has(path.slice(1))) continue;
        for (const entry of (await this.host.listSdDirectory(board, path)).entries) {
          if (entry.kind === "file") files.push({ directory, name: entry.name, size: entry.size });
        }
      }
      return files;
    });
    this.tail = edit.then(() => undefined, () => undefined);
    return edit;
  }

  private release() {
    for (const dispose of this.cleanup.splice(0)) dispose();
  }

  private async activate(request: StudioRunRequest, signal: AbortSignal) {
    if (signal.aborted || this.disposed) return;
    this.release();
    const snapshot = emptyStudioRuntimeSnapshot(request.boardId);
    snapshot.packageSha256 = request.packageDigest;
    snapshot.status = "preparing";
    let logBuffer = "";
    let failed = false;
    let watch: ((identity: PosRuntimeIdentity) => void) | undefined;
    let runtimeIdentity: PosRuntimeIdentity | undefined;
    let timeoutMessage: string | undefined;
    let phase: { name: PosRuntimePhase; startedAt: number } | undefined;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    let diagnosticSequence = 0;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const emit = (includeCancelled = false) => {
      if ((!signal.aborted || includeCancelled) && !this.disposed) this.changed(request.runId, {
        ...snapshot, posAppLogs: [...snapshot.posAppLogs], diagnostics: [...snapshot.diagnostics],
      });
    };
    const flush = (includeCancelled = false) => {
      flushTimer = undefined;
      if (logBuffer) {
        snapshot.posAppLogs = [...snapshot.posAppLogs, logBuffer].slice(-100);
        logBuffer = "";
      }
      emit(includeCancelled);
    };
    const enterPhase = (name?: PosRuntimePhase) => {
      clearTimeout(slowTimer);
      snapshot.slowPhase = undefined;
      if (phase) logBuffer += `[studio] ${phase.name} ${((Date.now() - phase.startedAt) / 1000).toFixed(1)}s\n`;
      phase = name && { name, startedAt: Date.now() };
      if (name) slowTimer = setTimeout(() => { snapshot.slowPhase = name; emit(); }, SLOW_PHASE_MS);
    };
    const fail = (message: string, unavailable = false, includeCancelled = false) => {
      enterPhase();
      failed = true;
      snapshot.status = unavailable ? "unavailable" : "failed";
      if (!snapshot.diagnostics.some(item => item.message === message)) {
        snapshot.diagnostics = [...snapshot.diagnostics, { id: `${request.runId}-${++diagnosticSequence}`, level: "error" as const, source: "runtime" as const, message: message.slice(0, 8192), timestamp: new Date().toISOString() }].slice(-100);
      }
      flush(includeCancelled);
    };
    this.reportStop = message => {
      if (message) fail(message, false, true);
      else { snapshot.status = "stopped"; flush(true); }
    };
    emit();
    this.cleanup.push(() => clearTimeout(slowTimer));
    try {
      const board = simulatorBoardForStudio(request.boardId);
      if (!board) { fail("simulator_board_unavailable: X4 Pro", true); await this.host.stopSim(); return; }
      this.cleanup.push(await this.host.subscribeSerialLog(chunk => {
        logBuffer += chunk;
        // 启动日志可在一次事件循环中突发输出；分块保留，不能丢掉最早的真实错误。
        while (logBuffer.length >= 8192) {
          snapshot.posAppLogs = [...snapshot.posAppLogs, logBuffer.slice(0, 8192)].slice(-100);
          logBuffer = logBuffer.slice(8192);
        }
        if (!flushTimer) flushTimer = setTimeout(flush, 120);
      }));
      this.cleanup.push(() => { if (flushTimer) clearTimeout(flushTimer); });
      this.cleanup.push(await this.host.subscribeSimulatorError(message => {
        if (!/^\[browser\] \w+ failed: /.test(message)) { timeoutMessage = undefined; fail(message); }
      }));
      // 必须先监听，再打开应用，以保留 open 终态之前发生的启动错误。
      const health = await createPosRuntimeHealthMonitor(this.host, result => {
        if (!result.ok || result.state === "failed") { timeoutMessage = undefined; fail(result.error || "runtime_failed"); return; }
        if (timeoutMessage && result.state === "running") {
          const recovered = timeoutMessage;
          timeoutMessage = undefined;
          failed = false;
          snapshot.diagnostics = snapshot.diagnostics.filter(item => item.message !== recovered);
        }
        if (!failed) { snapshot.status = result.state === "running" ? "running" : "stopped"; emit(); }
      });
      this.cleanup.push(health.dispose);
      watch = health.watch;
      const prepared = await applyPosDevPackage({
        schemaVersion: 1, revision: 1, appId: request.appId, version: request.version,
        packageDigest: request.packageDigest, packageUrl: "/__pos/package/1.pap", board,
      }, request.bytes, this.host, signal, undefined, this.timeoutMs, identity => { runtimeIdentity = identity; health.observe(identity); }, enterPhase);
      health.watch({ requestId: prepared.openRequestId, appId: request.appId, version: request.version, packageDigest: request.packageDigest });
      enterPhase();
      flush();
    } catch (error) {
      if (!signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        fail(message, /unavailable|firmware_missing/.test(message));
        if (runtimeIdentity && watch && /\bpos_runtime_(?:open|running)_timeout\b/.test(message)) {
          timeoutMessage = message;
          watch(runtimeIdentity);
        }
      }
    }
  }
}
