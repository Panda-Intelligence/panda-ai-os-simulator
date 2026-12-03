import React from "react";
import { createRoot } from "react-dom/client";
import { SimulatorDevicePane } from "../../src/components/SimulatorDevicePane";
import type { SimulatorHostBridge } from "../../src/simulatorBridge";
import "../../src/panda-ide.css";
import "../../src/App.css";

const probe = {
  reads: 0,
  completedReads: 0,
  confirms: 0,
  stops: 0,
  imports: [] as { boardId: string; bytes: number[] }[],
  deferRead: false,
  importError: "",
  releaseRead: undefined as (() => void) | undefined,
};
Object.assign(window, { __sdImportProbe: probe });
window.confirm = (async () => {
  probe.confirms += 1;
  throw new Error("plugin:dialog|message not allowed");
}) as unknown as typeof window.confirm;
const readFile = File.prototype.arrayBuffer;
File.prototype.arrayBuffer = async function () {
  probe.reads += 1;
  if (probe.deferRead) await new Promise<void>((resolve) => { probe.releaseRead = resolve; });
  const bytes = await readFile.call(this);
  probe.completedReads += 1;
  return bytes;
};

const bridge: SimulatorHostBridge = {
  chooseFirmware: async () => undefined,
  readSdRootPath: async () => "Browser sandbox",
  listSdDirectory: async (_boardId, path) => ({ path, entries: [] }),
  readSdFile: async (boardId, path) => ({ path, bytes: new ArrayBuffer(boardId.length) }),
  writeSdFile: async () => {},
  createSdDirectory: async () => {},
  deleteSdPath: async () => {},
  exportSdImage: async () => ({ path: "/", byteLength: 1, bytes: new ArrayBuffer(1),
    templateFingerprint: null, storedTemplateFingerprint: null, templateConflict: false }),
  importSdImage: async (boardId, bytes) => {
    if (probe.importError) throw new Error(probe.importError);
    probe.imports.push({ boardId, bytes: Array.from(bytes) });
  },
  startSim: async () => "started",
  stopSim: async () => { probe.stops += 1; return "stopped"; },
  fullRebootSim: async () => "started",
  releaseButtons: async () => true,
  injectButton: async () => true,
  injectTouch: async () => true,
  injectPeripheralControl: async () => true,
  subscribeSerialLog: async () => () => {},
  subscribeSimulatorError: async () => () => {},
  subscribeFramebuffer: async () => () => {},
  subscribePeripheralControl: async () => () => {},
};

const view = createRoot(document.getElementById("root")!);
Object.assign(probe, { unmount: () => view.unmount() });
view.render(<SimulatorDevicePane hostBridge={bridge} />);
