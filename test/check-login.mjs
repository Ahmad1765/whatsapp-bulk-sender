// Checks the login against the real WhatsApp, under the phone's limits: npm run check:login (about 4 minutes)
// It gets a real code for a made-up number, cuts the connection, closes the program, and waits past WhatsApp's own time
// limit. The code on screen must never change. Needs the bundle, so run npm run apk first.

import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const bundle = join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'sender')
if (!existsSync(bundle)) throw new Error('Run npm run apk first')
const dir = mkdtempSync(join(tmpdir(), 'check-login-'))
cpSync(bundle, dir, { recursive: true })
mkdirSync(join(dir, 'data'))
writeFileSync(join(dir, 'data', 'key.txt'), 'k')
writeFileSync(join(dir, 'cut.cjs'), `const tls = require('node:tls'), open = new Set(), real = tls.connect
tls.connect = (...a) => { const s = real(...a); open.add(s); s.on('close', () => open.delete(s)); return s }
process.on('message', () => { for (const s of open) s.destroy() })`)

const PORT = 20000 + Math.floor(Math.random() * 9000)
const URL_ = `http://127.0.0.1:${PORT}/api/`
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const ask = async (path, body) => (await fetch(URL_ + path, { method: body ? 'POST' : 'GET', headers: { 'x-key': 'k' }, body: body && JSON.stringify(body) })).json()
let app
async function start () {
  app = spawn(process.execPath, ['-r', join(ROOT, 'android', 'like-phone.cjs'), '-r', join(dir, 'cut.cjs'), join(dir, 'server.mjs')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', PUBLIC_URL: 'http://127.0.0.1' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  for (let i = 0; i < 100; i++) { try { return await ask('state') } catch { await pause(200) } }
  throw new Error('The program did not start')
}
async function same (code, seconds, what) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await pause(200)) {
    const { wa } = await ask('state')
    if (wa.pairingCode !== code || wa.connection !== 'pairing') throw new Error(`${what}: the code changed: ${JSON.stringify(wa)}`)
  }
  console.log('ok:', what)
}

try {
  await start()
  await ask('link', { phone: '12025550143' }) // 555-01xx numbers are kept for fiction, so nobody gets an alert
  let code
  for (let i = 0; i < 150 && !code; i++) { await pause(200); const { wa } = await ask('state'); code = wa.pairingCode; if (wa.error) throw new Error(wa.error) }
  if (!code) throw new Error('No code came')
  console.log('ok: WhatsApp gave a code')
  for (let i = 1; i <= 3; i++) { app.send('cut'); await same(code, 12, `connection cut ${i}`) }
  app.kill()
  await new Promise((r) => app.on('exit', r))
  await start()
  await same(code, 175, 'closed and opened again, then past the usual time limit')
  await ask('unlink', {})
  if ((await ask('state')).wa.connection !== 'disconnected') throw new Error('Cancelling did not work')
  console.log('ok: cancelled')
} catch (e) {
  console.error('FAILED:', e.message)
  process.exitCode = 1
} finally {
  app?.kill()
  await pause(500)
  rmSync(dir, { recursive: true, force: true })
}
