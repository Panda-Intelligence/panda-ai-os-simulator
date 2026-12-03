import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

for (const key of ["PLAYWRIGHT_MODULE", "CHROME_EXECUTABLE", "SIMULATOR_TEST_OUT"]) {
  if (!process.env[key]) throw new Error(`Explicit ${key} required`);
}
const { chromium } = await import(pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(process.env.SIMULATOR_TEST_OUT);
await mkdir(output, { recursive: true });
const server = await createServer({ root, configFile: false, plugins: [react(), {
  name: "sd-import-confirmation-test",
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.url !== "/__sd-import") return next();
      response.setHeader("Content-Type", "text/html");
      void server.transformIndexHtml(request.url,
        '<!doctype html><html><body><div id="root"></div><script type="module" src="/tests/fixtures/sd-import.tsx"></script></body></html>')
        .then((html) => response.end(html)).catch(next);
    });
  },
}], server: { host: "127.0.0.1", port: 0 } });
await server.listen();
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_EXECUTABLE });
const report = { passed: false, projects: [], errors: [] };

try {
  for (const project of ["chromium", "mobile-chrome"]) {
    const context = await browser.newContext({ viewport: project === "chromium"
      ? { width: 1440, height: 1000 } : { width: 393, height: 851 },
    isMobile: project === "mobile-chrome", hasTouch: project === "mobile-chrome", serviceWorkers: "block" });
    const page = await context.newPage();
    page.on("pageerror", (error) => report.errors.push(String(error)));
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (["http:", "https:"].includes(url.protocol) && url.origin !== origin) return route.abort();
      return route.continue();
    });
    const input = page.locator('input[type="file"][accept=".img,application/octet-stream"]');
    const group = page.getByRole("group", { name: "Import SD backup", exact: true });
    const choose = () => input.setInputFiles({ name: "preserved.img", mimeType: "application/octet-stream", buffer: Buffer.from([0, 10, 128, 255]) });
    const counts = () => page.evaluate(() => ({ reads: window.__sdImportProbe.reads, imports: window.__sdImportProbe.imports,
      confirms: window.__sdImportProbe.confirms, stops: window.__sdImportProbe.stops }));
    await page.goto(origin + "/__sd-import");
    await input.waitFor({ state: "attached" });
    await page.waitForFunction(() => document.querySelector('.ide-sdcard__status')?.textContent?.includes("Ready")
      || [...document.querySelectorAll("button")].some((button) => button.textContent === "Import SD backup" && !button.disabled));

    await choose();
    await group.waitFor();
    assert.deepEqual(await counts(), { reads: 0, imports: [], confirms: 0, stops: 0 });
    await group.getByRole("button", { name: "Cancel import" }).click();
    await group.waitFor({ state: "detached" });
    assert.deepEqual(await counts(), { reads: 0, imports: [], confirms: 0, stops: 0 });

    await choose();
    await group.getByRole("button", { name: "Import SD backup", exact: true }).click();
    await page.waitForFunction(() => window.__sdImportProbe.imports.length === 1);
    const successful = await counts();
    assert.equal(successful.reads, 1);
    assert.deepEqual(successful.imports[0].bytes, [0, 10, 128, 255]);
    assert.equal(successful.confirms, 0);
    assert.equal(successful.stops, 0);

    await choose();
    await page.locator('[name="simulatorBoard"]').selectOption("s37uc");
    await group.waitFor({ state: "detached" });
    assert.equal((await counts()).reads, 1);
    await choose();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("pos-dev-state", { detail: { running: true } })));
    await group.waitFor({ state: "detached" });
    assert.equal((await counts()).reads, 1);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("pos-dev-state", { detail: { running: false } })));

    await page.evaluate(() => { window.__sdImportProbe.deferRead = true; });
    await choose();
    await group.getByRole("button", { name: "Import SD backup", exact: true }).click();
    await page.waitForFunction(() => window.__sdImportProbe.releaseRead);
    assert.equal(await page.locator('[name="simulatorBoard"]').isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Quick Launch", exact: true }).isDisabled(), true);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("pos-dev-state", { detail: { running: true } })));
    await page.evaluate(() => window.__sdImportProbe.releaseRead());
    await page.waitForFunction(() => !document.querySelector('[name="simulatorBoard"]').disabled);
    assert.equal((await counts()).imports.length, 1);
    await page.evaluate(() => {
      window.__sdImportProbe.releaseRead = undefined;
      window.dispatchEvent(new CustomEvent("pos-dev-state", { detail: { running: false } }));
    });
    await choose();
    await group.getByRole("button", { name: "Import SD backup", exact: true }).click();
    await page.waitForFunction(() => window.__sdImportProbe.releaseRead);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("pos-dev-state", { detail: { board: "mofei" } })));
    await page.evaluate(() => window.__sdImportProbe.releaseRead());
    await page.waitForFunction(() => !document.querySelector('[name="simulatorBoard"]').disabled);
    assert.equal((await counts()).imports.length, 1);
    await page.evaluate(() => {
      window.__sdImportProbe.deferRead = false;
      window.__sdImportProbe.importError = "sd_import_refused";
    });
    await choose();
    await group.getByRole("button", { name: "Import SD backup", exact: true }).click();
    await page.getByText("sd_import_refused", { exact: true }).waitFor();
    assert.equal((await counts()).imports.length, 1);
    assert.equal((await counts()).confirms, 0);
    await page.evaluate(() => {
      window.__sdImportProbe.deferRead = true;
      window.__sdImportProbe.releaseRead = undefined;
    });
    await choose();
    await group.getByRole("button", { name: "Import SD backup", exact: true }).click();
    await page.waitForFunction(() => window.__sdImportProbe.releaseRead);
    await page.evaluate(() => {
      window.__sdImportProbe.unmount();
      window.__sdImportProbe.releaseRead();
    });
    await page.waitForFunction(() => window.__sdImportProbe.completedReads === window.__sdImportProbe.reads);
    assert.equal((await counts()).imports.length, 1);
    report.projects.push({ project, explicitConsent: true, cancellationPreserved: true,
      boardChangeDiscarded: true, runningChangeDiscarded: true, inFlightReadInvalidated: true,
      unmountInvalidated: true, refusedImportVisible: true });
    await context.close();
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = String(error);
  throw error;
} finally {
  await writeFile(resolve(output, "result.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
  await browser.close();
  await server.close();
}
