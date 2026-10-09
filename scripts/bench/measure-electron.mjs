// Measures the Electron app in `--dir` (a checkout of main): a cold install, the build, the packaged app, and how it runs.
// Usage: bun scripts/bench/measure-electron.mjs --dir <checkout> --out <json> [--runs 5] [--idle 30] [--skip-package]
import { existsSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { diskBytes, familyTool, fileBytes, findFirst, host, launch, median, sleep, tempDir, timed } from "./lib.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : fallback; };
const dir = opt("dir"), out = opt("out");
const runs = Number(opt("runs", 5)), idle = Number(opt("idle", 30));
if (!dir || !out) { console.error("usage: --dir <checkout> --out <json>"); process.exit(2); }

const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const onlyRun = args.includes("--only-run"); // measure how it runs again, keeping the install/build/package numbers already in --out
const result = onlyRun && existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : { runtime: "electron", host: host(), commit: null, install: {}, build: {}, package: {}, run: {} };
const cwd = { cwd: dir };

if (!onlyRun) {
// 1. a cold install: no node_modules, and a store that has nothing in it
rmSync(join(dir, "node_modules"), { recursive: true, force: true });
const store = tempDir("tg-pnpm-store-");
// Electron 44 no longer downloads its binary on install, but the postinstall (electron-rebuild, branding) needs it: the
// documented way is to fetch it when the first install trips on it, then install again (the command HostApp runs).
const electronCache = tempDir("tg-electron-cache-");
result.install.seconds = timed("install (cold)", "sh", ["-c", "pnpm install --frozen-lockfile || { node node_modules/electron/install.js && pnpm install --frozen-lockfile; }"], { ...cwd, env: { npm_config_store_dir: store, electron_config_cache: electronCache } });
result.install.electronBinaryBytes = diskBytes(electronCache);
result.install.nodeModulesBytes = diskBytes(join(dir, "node_modules"));
result.install.storeBytes = diskBytes(store);
result.install.packages = existsSync(join(dir, "node_modules/.pnpm")) ? readdirSync(join(dir, "node_modules/.pnpm")).filter((n) => n !== "node_modules" && !n.startsWith("lock")).length : null;
result.install.directDependencies = Object.keys(pkg.dependencies ?? {}).length;
result.install.directDevDependencies = Object.keys(pkg.devDependencies ?? {}).length;

// 2. the build (main, preload and renderer)
rmSync(join(dir, "out"), { recursive: true, force: true });
result.build.seconds = timed("build", "pnpm", ["exec", "electron-vite", "build"], cwd);
result.build.outBytes = diskBytes(join(dir, "out"));
result.build.rendererBytes = diskBytes(join(dir, "out/renderer"));

// 3. the packaged app (unsigned: there is no Developer ID here, and signing does not change the size)
rmSync(join(dir, "dist"), { recursive: true, force: true });
}
if (!args.includes("--skip-package")) {
  if (!onlyRun) result.package.seconds = timed("package", "pnpm", ["dist", "--", "-c.mac.identity=null"], { ...cwd, env: { CSC_IDENTITY_AUTO_DISCOVERY: "false" } });
  const dist = join(dir, "dist");
  const app = join(dist, "mac-arm64/Those guys.app");
  if (!onlyRun) {
    result.package.appBytes = diskBytes(app);
    result.package.dmgBytes = fileBytes(findFirst(dist, (p) => p.endsWith(".dmg")) ?? "");
    result.package.zipBytes = fileBytes(findFirst(dist, (p) => p.endsWith(".zip")) ?? "");
  }

  // 4. how it runs: launch to a rendered window, and the memory of the whole family after it idles
  const family = familyTool();
  const samples = [];
  let retries = 0;
  for (let i = 0; i < runs; i += 1) {
    const port = 9400 + i;
    const data = tempDir("tg-bench-data-");
    const sample = await launch({
      command: join(app, "Contents/MacOS/Those guys"), args: [`--remote-debugging-port=${port}`],
      env: { TG_USER_DATA: data }, idleSeconds: idle, family,
      isReady: async () => {
        try {
          const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
          const page = targets.find((t) => t.type === "page");
          if (!page) return false;
          const ws = new WebSocket(page.webSocketDebuggerUrl);
          await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
          const answer = await new Promise((resolve) => {
            ws.onmessage = (m) => resolve(JSON.parse(m.data));
            ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "!!document.querySelector('.rail .nv')", returnByValue: true } }));
          });
          ws.close();
          return answer.result?.result?.value === true;
        } catch { return false; }
      },
    });
    if (!sample.processes.length) { console.log(`  run ${i + 1}: the app was gone by the time memory was read; retrying`); if (++retries > 6) throw new Error("memory could not be read"); i -= 1; continue; }
    console.log(`  run ${i + 1}: ready ${sample.readyMs.toFixed(0)} ms, ${(sample.footprint / 1048576).toFixed(0)} MB across ${sample.processes.length} processes`);
    samples.push(sample);
    await sleep(2000);
  }
  result.run = {
    samples: samples.length, idleSeconds: idle,
    readyMs: samples.map((s) => Math.round(s.readyMs)), medianReadyMs: Math.round(median(samples.map((s) => s.readyMs))),
    footprintBytes: samples.map((s) => s.footprint), medianFootprintBytes: Math.round(median(samples.map((s) => s.footprint))),
    medianRssBytes: Math.round(median(samples.map((s) => s.rss))), processes: samples[0].processes,
  };
}
writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
console.log(`\nwrote ${out}`);
