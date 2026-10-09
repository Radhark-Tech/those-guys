// The app ships TypeScript's native compiler for its language server. It goes in as an app resource (out/tsc →
// Resources/tsc) with the lib.*.d.ts files it reads beside itself.
import { cpSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

const fromTs = createRequire(createRequire(import.meta.url).resolve('typescript/package.json'))
const pkg = dirname(fromTs.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`))
rmSync('out/tsc', { recursive: true, force: true })
cpSync(`${pkg}/lib`, 'out/tsc', { recursive: true })
