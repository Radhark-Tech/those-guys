// After a release build: Launch Services registered the built app and each DMG the bundler mounted (/Volumes/dmg.*), all with
// the widget extension inside. With copies of other versions known, WidgetKit refuses to redraw the installed app's widgets
// ("Bundle version did not match"), so every copy outside /Applications is unregistered.
import { execFileSync } from 'node:child_process'

const LS = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
if (process.platform !== 'darwin') process.exit(0)
const dump = execFileSync(LS, ['-dump'], { encoding: 'utf8', maxBuffer: 1 << 30 })
const paths = new Set(
  dump.split(/\n-{10,}\n/)
    .filter((r) => /^identifier: +com\.thoseguys\.app(\.widgets)?$/m.test(r))
    .map((r) => r.match(/^path: +(.+\.app(?:ex)?) \(0x[0-9a-f]+\)$/m)?.[1])
    .filter((p) => p && !p.startsWith('/Applications/')),
)
for (const p of paths) execFileSync(LS, ['-u', p])
console.log(`lsclean: unregistered ${paths.size} stale copies`)
