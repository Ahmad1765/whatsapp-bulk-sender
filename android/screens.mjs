// The screens as they go into the Android app. The browser inside a phone (WebView) can be years old, and one word of
// newer JavaScript leaves it on "Loading" for good. So this writes them in older JavaScript, in one file.
import { build } from 'esbuild'
import { cpSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')

export async function packScreens (to) {
  cpSync(PUBLIC, to, { recursive: true })
  await build({ entryPoints: [join(PUBLIC, 'app.js')], outfile: join(to, 'app.js'), bundle: true, format: 'iife', target: 'chrome64', charset: 'utf8', logLevel: 'warning', allowOverwrite: true })
}
