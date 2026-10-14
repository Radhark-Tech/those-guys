// Measures the Tauri app in `--dir` (this branch's checkout) the same way measure-electron.mjs measures the Electron one: a
// cold install, the build, the packaged app, and how it runs.
// Usage: bun scripts/bench/measure-tauri.mjs --dir <checkout> --out <json> [--runs 5] [--idle 30] [--only-run] [--skip-package]
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { diskBytes, familyTool, fileBytes, findFirst, host, launch, median, sleep, tempDir, timed } from "./lib.mjs";

const args = process.argv.slice(2);
const require_path = (p) => (p ? resolve(p) : p); // the app is started by path: relative would depend on where this is run from
const opt = (name, fallback) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : fallback; };
const dir = require_path(opt("dir")), out = opt("out");
const runs = Number(opt("runs", 5)), idle = Number(opt("idle", 30));
if (!dir || !out) { console.error("usage: --dir <checkout> --out <json>"); process.exit(2); }

const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const onlyRun = args.includes("--only-run");
const result = onlyRun && existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : { runtime: "tauri", host: host(), install: {}, build: {}, package: {}, run: {} };
const cwd = { cwd: dir };
const bundle = join(dir, "src-tauri/target/release/bundle");

if (!onlyRun) {
  // 1. a cold install: no node_modules, and a package cache with nothing in it
  rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  const cache = tempDir("tg-bun-cache-");
  result.install.seconds = timed("install (cold)", "bun", ["install", "--frozen-lockfile"], { ...cwd, env: { BUN_INSTALL_CACHE_DIR: cache } });
  result.install.nodeModulesBytes = diskBytes(join(dir, "node_modules"));
  result.install.storeBytes = diskBytes(cache);
  result.install.packages = (readFileSync(join(dir, "bun.lock"), "utf8").match(/^ {4}"[^"]+": \[/gm) ?? []).length;
  result.install.directDependencies = Object.keys(pkg.dependencies ?? {}).length;
  result.install.directDevDependencies = Object.keys(pkg.devDependencies ?? {}).length;

  // 2. the build: the page, and the sidecar
  result.build.webSeconds = timed("build web", "bun", ["run", "build:web"], cwd);
  result.build.rendererBytes = diskBytes(join(dir, "dist"));
  result.build.sidecarSeconds = timed("build sidecar", "bun", ["run", "build:sidecar"], cwd);
  result.build.sidecarBytes = fileBytes(findFirst(join(dir, "src-tauri/binaries"), (p) => p.includes("those-guys-sidecar")) ?? "");
  result.build.seconds = result.build.webSeconds + result.build.sidecarSeconds;

  // 3. the packaged app: a clean Rust target (the whole shell compiled, release profile with LTO), unsigned
  if (!args.includes("--skip-package")) {
    rmSync(join(dir, "src-tauri/target"), { recursive: true, force: true });
    result.package.seconds = timed("package (clean target)", "bun", ["run", "dist:mac"], cwd);
    result.package.appBytes = diskBytes(join(bundle, "macos/Those guys.app"));
    result.package.dmgBytes = fileBytes(findFirst(join(bundle, "dmg"), (p) => p.endsWith(".dmg")) ?? "");
    result.package.shellBytes = fileBytes(join(bundle, "macos/Those guys.app/Contents/MacOS/those-guys"));
    result.package.sidecarBytes = fileBytes(join(bundle, "macos/Those guys.app/Contents/MacOS/those-guys-sidecar"));
  }
}

// 4. how it runs: launch to the first screen drawn (the page says so), and the memory of the whole family after it idles
if (!args.includes("--skip-package")) {
  const app = join(bundle, "macos/Those guys.app/Contents/MacOS/those-guys");
  const family = familyTool();
  const samples = [];
  let retries = 0;
  for (let i = 0; i < runs; i += 1) {
    const data = tempDir("tg-bench-data-");
    const sample = await launch({ command: app, env: { TG_USER_DATA: data, TG_BENCH: "1" }, idleSeconds: idle, family, isReady: async (output) => output.includes("TG_BENCH_READY") });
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
