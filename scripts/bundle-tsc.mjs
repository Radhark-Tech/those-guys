// The app ships TypeScript's native compiler for its language server. It goes in as an extra resource, beside the
// app.asar, since a binary inside the archive can't be spawned and electron-builder never packs .d.ts files (its lib.*.d.ts).
import { cpSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

const fromTs = createRequire(createRequire(import.meta.url).resolve('typescript/package.json'))
const pkg = dirname(fromTs.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`))
rmSync('out/tsc', { recursive: true, force: true })
cpSync(`${pkg}/lib`, 'out/tsc', { recursive: true })
