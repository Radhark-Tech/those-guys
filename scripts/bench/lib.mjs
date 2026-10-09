// Shared bits of the benchmark harness: timed commands, sizes, and the memory of an app's whole family of processes.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { cpus, platform, release, tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

/** Runs a command to completion and returns how long it took. A failing command is an error: a benchmark of a broken build is a lie. */
export function timed(label, command, args, options = {}) {
  console.log(`▸ ${label}: ${command} ${args.join(" ")}`);
  const started = performance.now();
  const result = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"], ...options, env: { ...process.env, ...(options.env ?? {}) } });
  const seconds = (performance.now() - started) / 1000;
  if (result.status !== 0) throw new Error(`${label} failed (${result.status ?? result.signal})`);
  console.log(`  ${label}: ${seconds.toFixed(1)} s`);
  return seconds;
}

/** Bytes on disk (what `du` reports, in 1 KiB blocks), like Finder's "size on disk". */
export function diskBytes(path) {
  if (!existsSync(path)) return null;
  return Number(execFileSync("du", ["-sk", path], { encoding: "utf8" }).split(/\s/)[0]) * 1024;
}
export const fileBytes = (path) => (existsSync(path) ? statSync(path).size : null);
export const findFirst = (dir, test) => (existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)).find(test) : undefined);

export const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

export function host() {
  const out = (command, args) => { try { return execFileSync(command, args, { encoding: "utf8" }).trim(); } catch { return null; } };
  return { os: `${platform()} ${release()}`, cpu: cpus()[0]?.model, cores: cpus().length, node: process.version, bun: out("bun", ["--version"]), pnpm: out("pnpm", ["--version"]), rustc: out("rustc", ["--version"]), at: new Date().toISOString() };
}

/** Compiles the Swift helper that sums the memory of an app and everything running for it (see family.swift). */
export function familyTool() {
  const out = join(tempDir("tg-bench-"), "family");
  execFileSync("swiftc", ["-O", join(import.meta.dirname, "family.swift"), "-o", out], { stdio: "inherit" });
  return (pid) => JSON.parse(execFileSync(out, [String(pid)], { encoding: "utf8" }));
}

/**
 * Starts the app and waits for it to say it is ready (`isReady` is polled). Returns the time from launch to ready, the
 * memory of its family after `idleSeconds` of doing nothing, and stops it.
 */
export async function launch({ command, args = [], env = {}, isReady, idleSeconds = 30, family, timeoutMs = 90000 }) {
  const started = performance.now();
  // The app checks GitHub for a newer release at launch and, if the person says yes (or a dialog is left alone), replaces
  // itself with it: a bad token keeps a benchmark from measuring a different build than the one in the folder.
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GH_TOKEN: "bench-no-updates", GITHUB_TOKEN: "bench-no-updates", ...env }, detached: true });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  try {
    let readyMs = null;
    while (performance.now() - started < timeoutMs) {
      if (child.exitCode !== null) throw new Error(`the app exited early (${child.exitCode})\n${output.slice(-1500)}`);
      if (await isReady(output)) { readyMs = performance.now() - started; break; }
      await sleep(50);
    }
    if (readyMs === null) throw new Error(`the app never became ready\n${output.slice(-1500)}`);
    await sleep(idleSeconds * 1000);
    const memory = family(child.pid);
    if (!memory.processes.length) console.log(`  (pid ${child.pid} exit code ${child.exitCode}, signal ${child.signalCode}; output tail: ${output.slice(-300).replace(/\n/g, " | ")})`);
    return { readyMs, footprint: memory.footprint, rss: memory.rss, processes: memory.processes.map(({ name, footprint }) => ({ name, footprint })) };
  } finally {
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
    await sleep(1500);
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
  }
}
