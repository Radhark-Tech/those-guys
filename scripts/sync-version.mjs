// package.json's version is the app's: the shell's Cargo.toml and tauri.conf.json carry it too (the bundle's name and the
// updater's comparison come from there), so a release bumps one number and this copies it. Run by `dist`.
import { readFileSync, writeFileSync } from 'node:fs'

const version = JSON.parse(readFileSync('package.json', 'utf8')).version
const conf = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'))
if (conf.version !== version) {
  conf.version = version
  writeFileSync('src-tauri/tauri.conf.json', JSON.stringify(conf, null, 2) + '\n')
}
const cargo = readFileSync('src-tauri/Cargo.toml', 'utf8')
const next = cargo.replace(/^version = ".*"$/m, `version = "${version}"`)
if (next !== cargo) writeFileSync('src-tauri/Cargo.toml', next)
console.log(`version ${version}`)
