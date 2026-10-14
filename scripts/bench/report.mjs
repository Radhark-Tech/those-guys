// Turns the two measurements (measure-electron.mjs and measure-tauri.mjs) into the charts and tables of the migration PR.
// Usage: bun scripts/bench/report.mjs --electron <json> --tauri <json> --out docs/tauri-migration
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : fallback; };
const electron = JSON.parse(readFileSync(opt("electron"), "utf8"));
const tauri = JSON.parse(readFileSync(opt("tauri"), "utf8"));
const out = opt("out", "docs/tauri-migration");
mkdirSync(out, { recursive: true });

const MB = 1e6; // what Finder and GitHub call a megabyte
const mb = (bytes) => bytes / MB;
const secs = (n) => n;
const pct = (before, after) => Math.round(((after - before) / before) * 100);

// ---- the numbers, in one place --------------------------------------------------------------------------------------
const e = electron, t = tauri;
const metrics = {
  appBytes: { label: "App on disk", unit: "MB", e: mb(e.package.appBytes), t: mb(t.package.appBytes) },
  dmgBytes: { label: "Installer (.dmg)", unit: "MB", e: mb(e.package.dmgBytes), t: mb(t.package.dmgBytes) },
  ready: { label: "Launch to first screen", unit: "ms", e: e.run.medianReadyMs, t: t.run.medianReadyMs },
  memory: { label: "Memory, idle (all processes)", unit: "MB", e: mb(e.run.medianFootprintBytes), t: mb(t.run.medianFootprintBytes) },
  processes: { label: "Processes, idle", unit: "", e: e.run.processes.length, t: t.run.processes.length },
  nodeModules: { label: "node_modules", unit: "MB", e: mb(e.install.nodeModulesBytes), t: mb(t.install.nodeModulesBytes) },
  installSeconds: { label: "Cold install", unit: "s", e: secs(e.install.seconds), t: secs(t.install.seconds) },
  packages: { label: "Installed packages", unit: "", e: e.install.packages, t: t.install.packages },
  directDeps: { label: "Direct dependencies", unit: "", e: e.install.directDependencies + e.install.directDevDependencies, t: t.install.directDependencies + t.install.directDevDependencies },
  buildSeconds: { label: "Build the app's code", unit: "s", e: secs(e.build.seconds), t: secs(t.build.seconds) },
  packageSeconds: { label: "Package (clean)", unit: "s", e: secs(e.package.seconds), t: secs(t.package.seconds) },
};

// ---- charts -------------------------------------------------------------------------------------------------------
const colors = { electron: "#7c8696", better: "#16a34a", worse: "#d97706", ink: "#1f2937", mute: "#6b7280", line: "#e5e7eb" };
const fmt = (n, unit) => (unit === "ms" ? `${Math.round(n).toLocaleString("en-US")} ms` : unit === "s" ? `${n.toFixed(n < 10 ? 1 : 0)} s` : unit === "MB" ? `${Math.round(n).toLocaleString("en-US")} MB` : Math.round(n).toLocaleString("en-US"));
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

function chart(file, title, subtitle, keys) {
  const rows = keys.map((k) => metrics[k]);
  const W = 760, left = 96, right = 120, rowH = 84, top = 76;
  const H = top + rows.length * rowH + 10;
  const barW = W - left - right - 90;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, system-ui, 'Segoe UI', sans-serif">`;
  svg += `<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="14" fill="#fff" stroke="${colors.line}"/>`;
  svg += `<text x="24" y="34" font-size="17" font-weight="650" fill="${colors.ink}">${esc(title)}</text>`;
  svg += `<text x="24" y="54" font-size="12" fill="${colors.mute}">${esc(subtitle)}</text>`;
  svg += `<g font-size="11" fill="${colors.mute}"><rect x="${W - 232}" y="24" width="10" height="10" rx="2" fill="${colors.electron}"/><text x="${W - 217}" y="33">Electron</text><rect x="${W - 156}" y="24" width="10" height="10" rx="2" fill="${colors.better}"/><text x="${W - 141}" y="33">Tauri (green: better)</text></g>`;
  rows.forEach((row, i) => {
    const y = top + i * rowH;
    const max = Math.max(row.e, row.t) || 1;
    const delta = pct(row.e, row.t);
    const verdict = Math.abs(delta) < 3 ? "same" : delta < 0 ? "better" : "worse";
    const tint = { better: colors.better, worse: colors.worse, same: colors.mute }[verdict];
    svg += `<text x="24" y="${y + 6}" font-size="13" font-weight="600" fill="${colors.ink}">${esc(row.label)}</text>`;
    for (const [j, [name, value, color]] of [["Electron", row.e, colors.electron], ["Tauri", row.t, verdict === "worse" ? colors.worse : verdict === "same" ? colors.electron : colors.better]].entries()) {
      const by = y + 16 + j * 26;
      const w = Math.max(3, (value / max) * barW);
      svg += `<text x="24" y="${by + 14}" font-size="11" fill="${colors.mute}">${name}</text>`;
      svg += `<rect x="${left}" y="${by}" width="${w.toFixed(1)}" height="18" rx="4" fill="${color}"/>`;
      svg += `<text x="${left + w + 8}" y="${by + 14}" font-size="12" fill="${colors.ink}">${fmt(value, row.unit)}</text>`;
    }
    svg += `<text x="${W - 24}" y="${y + 52}" font-size="${verdict === "same" ? 14 : 20}" font-weight="700" text-anchor="end" fill="${tint}">${verdict === "same" ? "same" : `${delta > 0 ? "+" : "−"}${Math.abs(delta)}%`}</text>`;
  });
  svg += "</svg>\n";
  writeFileSync(join(out, file), svg);
}

chart("size.svg", "How big it is", "Packaged app, macOS arm64. Lower is better.", ["appBytes", "dmgBytes"]);
chart("runtime.svg", "How it runs", `Median of ${t.run.samples} launches, ${t.run.idleSeconds} s idle. Memory is the whole app: every process it runs, WebView helpers included. Lower is better.`, ["ready", "memory", "processes"]);
chart("install.svg", "What it takes to set up", "A cold install: no node_modules, empty package cache. Lower is better.", ["installSeconds", "nodeModules", "packages", "directDeps"]);
chart("build.svg", "What it takes to build", "Clean builds on the same machine. Rust compiles the whole shell with LTO: lower is better, and Tauri's is slower.", ["buildSeconds", "packageSeconds"]);

// ---- the table and the notes ---------------------------------------------------------------------------------------
const row = (m) => `| ${m.label} | ${fmt(m.e, m.unit)} | ${fmt(m.t, m.unit)} | ${pct(m.e, m.t) > 0 ? "+" : pct(m.e, m.t) < 0 ? "−" : ""}${Math.abs(pct(m.e, m.t))}% |`;
const order = ["appBytes", "dmgBytes", "ready", "memory", "processes", "nodeModules", "installSeconds", "packages", "directDeps", "buildSeconds", "packageSeconds"];
const procs = (r) => r.run.processes.map((p) => `${p.name} (${Math.round(p.footprint / MB)} MB)`).join(", ");
const md = `# Electron → Tauri: what it measured

Measured on one machine, one after the other: ${e.host.cpu} (${e.host.cores} cores), ${e.host.os}. Electron: the app on \`main\` as it was when the migration started. Tauri: this branch. Raw numbers: \`benchmarks.json\`; reproduce with \`bun scripts/bench/measure-electron.mjs\`, \`measure-tauri.mjs\` and \`report.mjs\`.

![size](size.svg)
![runtime](runtime.svg)
![install](install.svg)
![build](build.svg)

| | Electron | Tauri | Change |
| --- | ---: | ---: | ---: |
${order.map((k) => row(metrics[k])).join("\n")}

## Reading it

- **Size.** The Electron app carries a whole Chromium (≈ 300 MB) next to the Claude Code binary (≈ 220 MB) it ships for the Agent SDK. Tauri uses the system's WebKit, so only the Claude binary, the bun sidecar (${Math.round(t.build.sidecarBytes / MB)} MB: bun's runtime plus the app's main process) and the small Rust shell (${Math.round(t.package.shellBytes / MB)} MB) are left.
- **Memory.** Idle, all processes counted (macOS \`phys_footprint\`, what Activity Monitor shows, including the WebView's helper processes that macOS runs on the app's behalf). Electron: ${procs(e)}. Tauri: ${procs(t)}.
- **Launch.** Time from starting the executable to the first screen of the app (the rail drawn). Electron is read through its DevTools port, Tauri through a one-line signal the page sends when it draws the rail (\`TG_BENCH=1\`).
- **What did not change.** The page (Monaco/VS Code services, xterm, React) is the same code and the same size on both: ${Math.round(mb(e.build.rendererBytes))} MB built. The gain is in everything around it.
- **What got worse.** Building. A cold \`cargo\` build of the shell with LTO is the slowest step, and it needs a Rust toolchain on the machine; Electron's packaging is a copy. The first build after a Rust change is incremental and quick (seconds).

## How it was measured

- Cold installs use an empty package cache each (pnpm store and Electron's download cache; bun's cache), so both pay their downloads.
- The Electron app is packaged unsigned (\`-c.mac.identity=null\`); the Tauri one is ad-hoc signed by the bundler. Neither is notarized, so the sizes are comparable.
- Launches run with \`GH_TOKEN\` set to a bad token: the app checks GitHub for a newer release at start and, when it finds one, replaces itself with it. Without that, a first attempt measured a self-updated 0.27.0 build instead of the one in the folder.
- Memory is read ${t.run.idleSeconds} s after the first screen with nothing open, so it is the cost of having the app up, not of a workload.
`;
writeFileSync(join(out, "BENCHMARKS.md"), md);
writeFileSync(join(out, "benchmarks.json"), JSON.stringify({ electron, tauri, summary: Object.fromEntries(order.map((k) => [k, { ...metrics[k], change: pct(metrics[k].e, metrics[k].t) }])) }, null, 2) + "\n");
console.log(`wrote ${out}/{size,runtime,install,build}.svg, BENCHMARKS.md, benchmarks.json`);
