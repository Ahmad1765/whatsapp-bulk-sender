// Shared test setup: runs copies of the server with the fake WhatsApp library.
// Each server runs in its own temp folder, so the real data/ and auth/ are never touched.

import assert from 'node:assert/strict'
import { register } from 'node:module'
import { mkdtemp, cp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

register('./hooks.js', import.meta.url)
export const { fake } = await import('./fake-baileys.js')

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const ME = '923000000009' // the account that is logged in
export const jid = (n) => n + '@s.whatsapp.net'

// The real clock, even if a test file moves Date.now forward
export const realNow = Date.now
export const pause = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitFor (what, check, ms = 6000) {
  const end = realNow() + ms
  while (realNow() < end) {
    if (await check()) return
    await pause(20)
  }
  assert.fail('Waited too long for: ' + what)
}

// Ports from 20000 up: browsers and fetch refuse some lower ones (5060, 6000, 6666 and others) as unsafe
let nextPort = 20000 + Math.floor(Math.random() * 15000)

// copyFrom: start on a copy of another server's saved data, like the laptop being switched back on
// loggedIn: the bot's login is saved, so the server reconnects by itself (copyFrom implies it)
// creds, backup: what creds.json holds, and the library's copy of it from before the last save
// env: settings the server is started with, as on the cloud server (HOST and so on)
// newInstall: no access key yet, so the server makes its own, as on a brand-new server
export async function startServer ({ copyFrom, loggedIn, creds = { account: {} }, backup, env = {}, newInstall = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sender-test-'))
  await cp(join(ROOT, 'server.js'), join(dir, 'server.js'))
  await cp(join(ROOT, 'public'), join(dir, 'public'), { recursive: true })
  await writeFile(join(dir, 'package.json'), '{"type":"module"}')
  if (copyFrom) {
    await cp(join(copyFrom, 'data'), join(dir, 'data'), { recursive: true })
  } else {
    await mkdir(join(dir, 'data'))
    if (!newInstall) await writeFile(join(dir, 'data', 'key.txt'), 'testkey')
  }
  if (copyFrom || loggedIn) {
    await mkdir(join(dir, 'auth'))
    await writeFile(join(dir, 'auth', 'creds.json'), typeof creds === 'string' ? creds : JSON.stringify(creds))
    if (backup) await writeFile(join(dir, 'auth', 'creds.json.bak'), JSON.stringify(backup))
  }
  const port = nextPort++
  const socketsBefore = fake.sockets.length
  process.env.PORT = String(port)
  process.env.BULK_QUIET_HOURS = env.BULK_QUIET_HOURS ?? 'off' // the tests also run at night
  fake.pairing = null
  fake.send = null
  fake.notOnWhatsApp = []
  Object.assign(fake, { otherJid: {}, checks: [], check: null, tokens: {}, numbers: {} })
  fake.lock = { isActive: false }
  fake.quota = { total_quota: -1 }
  fake.latest = [2, 3000, 999]
  // The server reads its settings when it starts, so they are set only while it loads
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
  Object.assign(process.env, env)
  try {
    await import(pathToFileURL(join(dir, 'server.js')).href)
  } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }

  // headers: extra or replacement headers, for example another key or the address Caddy passes on
  const api = async (path, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-key': 'testkey', 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const type = res.headers.get('content-type') || ''
    return { code: res.status, body: type.includes('json') ? await res.json() : await res.arrayBuffer(), type }
  }
  const state_ = async () => (await api('/api/state')).body
  const until = async (what, check, ms = 6000) => {
    const end = realNow() + ms
    let last
    while (realNow() < end) {
      last = await state_()
      if (check(last)) return last
      await pause(50)
    }
    assert.fail(`Waited too long for: ${what}\nLast state: ${JSON.stringify({ wa: last?.wa, bulk: last?.bulk }, null, 1)}`)
  }
  for (let i = 0; i < 50 && !(await api('/api/state').catch(() => null)); i++) await pause(20)
  return { api, state: state_, until, dir, port, socketsBefore }
}

// Waits until the server has made its socket, then plays "connected"
export async function reconnect (srv) {
  await waitFor('the server to start connecting', () => fake.sockets.length > srv.socketsBefore && fake.sockets.at(-1).ev.listenerCount('connection.update'))
  fake.sockets.at(-1).open()
  await srv.until('linked', (st) => st.wa.connection === 'open')
}

// A server that is logged in. contacts: what WhatsApp sends as the phone's saved contacts
export async function linkedServer ({ env, contacts } = {}) {
  const srv = await startServer({ env })
  await srv.api('/api/link', { phone: ME })
  const sock = fake.sockets.at(-1)
  sock.open()
  await srv.until('logged in', (s) => s.wa.connection === 'open')
  if (contacts) sock.ev.emit('contacts.upsert', contacts)
  fake.sent = []
  return { ...srv, sock }
}
