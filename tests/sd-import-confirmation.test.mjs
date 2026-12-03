import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = ts.createSourceFile("SimulatorDevicePane.tsx", readFileSync(new URL("../src/components/SimulatorDevicePane.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const functions = new Map();
function visit(node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isArrowFunction(node.initializer)) functions.set(node.name.text, node.initializer);
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["useEffect", "useLayoutEffect"].includes(node.expression.text) && node.arguments[0] && ts.isArrowFunction(node.arguments[0])) {
    const key = "effect:" + node.arguments[1]?.getText(source);
    if (!functions.has(key)) functions.set(key, node.arguments[0]);
  }
  ts.forEachChild(node, visit);
}
visit(source);
function productionFunction(name, scope) {
  const node = functions.get(name);
  assert.ok(node, "production handler exists: " + name);
  const output = ts.transpileModule("const extracted = " + node.getText(source) + ";", { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  return new Function(...Object.keys(scope), output + "\nreturn extracted;")(...Object.values(scope));
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness() {
  const decision = deferred();
  const calls = { reads: 0, imports: 0, refreshes: 0 };
  const bridge = { importSdImage: async (boardId, bytes) => { assert.equal(boardId, "mofei"); assert.equal(bytes.byteLength, 512); calls.imports++; } };
  const scope = {
    board: { id: "mofei" }, hostBridge: bridge, running: false, sdBusy: "idle", sdPath: "/",
    sdImageInputRef: { current: { value: "selected" } },
    sdImportOwnerRef: { current: { boardId: "mofei", bridge, running: false, generation: 0 } },
    sdImportActiveRef: { current: true },
    sdImportPendingRef: { current: null }, setSdImportConfirmation: () => undefined,
    t: (value) => value, window: { confirm: () => decision.promise },
    requestSdImportConfirmation: () => decision.promise,
    setSdBusy: () => undefined, setSdMessage: () => undefined,
    refreshSdDirectory: async () => { calls.refreshes++; },
  };
  if (functions.has("isSdImportCurrent")) scope.isSdImportCurrent = productionFunction("isSdImportCurrent", scope);
  const file = { name: "replacement.img", arrayBuffer: async () => { calls.reads++; return new ArrayBuffer(512); } };
  return { decision, calls, scope, file };
}

for (const result of [false, true, "yes", "reject"]) {
  test("actual SD import waits for explicit " + result + " confirmation", async () => {
    const f = harness();
    const operation = productionFunction("importSdImage", f.scope)(f.file);
    await Promise.resolve();
    assert.equal(f.calls.reads, 0, "an unresolved Promise cannot begin reading the replacement");
    assert.equal(f.calls.imports, 0, "an unresolved Promise cannot replace SD bytes");
    if (result === "reject") f.decision.reject(new Error("native dialog unavailable"));
    else f.decision.resolve(result);
    await operation;
    assert.equal(f.calls.reads, result === true ? 1 : 0);
    assert.equal(f.calls.imports, result === true ? 1 : 0);
  });
}

for (const change of ["board", "bridge", "running", "unmount"]) {
  test("actual SD import refuses a changed " + change + " owner", async () => {
    const f = harness();
    const operation = productionFunction("importSdImage", f.scope)(f.file);
    if (change === "board") f.scope.sdImportOwnerRef.current.boardId = "other";
    if (change === "bridge") f.scope.sdImportOwnerRef.current.bridge = {};
    if (change === "running") f.scope.sdImportOwnerRef.current.running = true;
    if (change === "unmount") f.scope.sdImportActiveRef.current = false;
    f.decision.resolve(true);
    await operation;
    assert.equal(f.calls.reads, 0);
    assert.equal(f.calls.imports, 0);
  });
}

test("SD import rechecks identity after the selected file is read", async () => {
  const f = harness();
  const bytes = deferred();
  f.file.arrayBuffer = () => { f.calls.reads++; return bytes.promise; };
  const operation = productionFunction("importSdImage", f.scope)(f.file);
  f.decision.resolve(true);
  for (let attempt = 0; attempt < 20 && f.calls.reads === 0; attempt++) await Promise.resolve();
  assert.equal(f.calls.reads, 1);
  f.scope.sdImportOwnerRef.current.boardId = "replacement-board";
  bytes.resolve(new ArrayBuffer(512));
  await operation;
  assert.equal(f.calls.imports, 0);
});

test("an old or duplicate confirmation cannot settle another SD selection", async () => {
  const pending = { current: null };
  const sequence = { current: 0 };
  const scope = {
    sdImportPendingRef: pending, sdImportSequenceRef: sequence, sdImportActiveRef: { current: true }, sdImportDialogRef: { current: null },
    setSdImportConfirmation: () => undefined,
  };
  const request = productionFunction("requestSdImportConfirmation", scope);
  const resolve = productionFunction("resolveSdImportConfirmation", scope);
  const first = request({ name: "first.img" });
  const oldId = pending.current.id;
  assert.equal(await request({ name: "duplicate.img" }), false);
  resolve(oldId, false);
  assert.equal(await first, false);
  const current = request({ name: "current.img" });
  const currentId = pending.current.id;
  resolve(oldId, true);
  assert.equal(pending.current.id, currentId);
  resolve(currentId, true);
  resolve(currentId, true);
  assert.equal(await current, true);
  const truthy = request({ name: "truthy.img" });
  resolve(pending.current.id, Promise.resolve(true));
  assert.equal(await truthy, false);
});


function commitOwner(f, next) {
  const owner = { ...f.scope.sdImportOwnerRef.current, ...next };
  f.scope.sdImportOwnerRef.current = owner;
  productionFunction("effect:[board.id, hostBridge, running]", {
    ...f.scope, board: { id: owner.boardId }, hostBridge: owner.bridge, running: owner.running,
  })();
}

for (const change of ["board", "bridge", "running"]) {
  test("SD import stays invalid after a changed " + change + " owner returns", async () => {
    const f = harness();
    const bytes = deferred();
    f.file.arrayBuffer = () => { f.calls.reads++; return bytes.promise; };
    const operation = productionFunction("importSdImage", f.scope)(f.file);
    f.decision.resolve(true);
    for (let attempt = 0; attempt < 20 && f.calls.reads === 0; attempt++) await Promise.resolve();
    assert.equal(f.calls.reads, 1);
    const original = { boardId: "mofei", bridge: f.scope.hostBridge, running: false };
    commitOwner(f, change === "board" ? { boardId: "other" } : change === "bridge" ? { bridge: {} } : { running: true });
    commitOwner(f, original);
    bytes.resolve(new ArrayBuffer(512));
    await operation;
    assert.equal(f.calls.imports, 0, "returning to the previous values cannot revive its approval");
  });
}

test("a settled approval cannot survive cleanup and rearm; a fresh request can", async () => {
  const f = harness();
  const lifecycle = productionFunction("effect:[]", f.scope);
  const cleanup = lifecycle();
  const bytes = deferred();
  f.file.arrayBuffer = () => { f.calls.reads++; return bytes.promise; };
  const operation = productionFunction("importSdImage", f.scope)(f.file);
  f.decision.resolve(true);
  for (let attempt = 0; attempt < 20 && f.calls.reads === 0; attempt++) await Promise.resolve();
  assert.equal(f.calls.reads, 1);
  cleanup();
  lifecycle();
  bytes.resolve(new ArrayBuffer(512));
  await operation;
  assert.equal(f.calls.imports, 0, "rearming cannot revive a settled approval");
  const freshFile = { name: "fresh.img", arrayBuffer: async () => new ArrayBuffer(512) };
  await productionFunction("importSdImage", f.scope)(freshFile);
  assert.equal(f.calls.imports, 1, "a fresh request uses the rearmed owner");
});
