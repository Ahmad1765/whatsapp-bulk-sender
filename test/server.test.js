// Tests for logging in, contacts and the access key, with a fake WhatsApp library.
// Each test runs its own copy of the server in a temp folder, so the real data/ and auth/ are never touched.
// Run: npm test

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { fake, ME, jid, pause, waitFor, startServer, reconnect, linkedServer } from './helpers.js'

// A clock the tests can move forward, so waiting hours takes no real time
const realNow = Date.now
let skew = 0
Date.now = () => realNow() + skew
const later = (minutes) => { skew += minutes * 60 * 1000 }

// ---------- logging in ----------

test('it connects with the current WhatsApp version: an old one is refused with error 405', async () => {
  const { api } = await startServer()
  await api('/api/link', { phone: ME })
  assert.deepEqual(fake.versions.at(-1), [2, 3000, 999])
})

test('if WhatsApp refuses the connection, it says so instead of showing "Connecting" forever', async () => {
  const { api, until, state } = await startServer()
  await api('/api/link', { phone: ME })
  const sockets = fake.sockets.length
  fake.sockets.at(-1).close(405)
  const s = await until('the error', (st) => st.wa.error)
  assert.match(s.wa.error, /refused the connection \(405\)/)
  assert.equal((await state()).wa.connection, 'disconnected')
  await pause(2500)
  assert.equal(fake.sockets.length, sockets, 'and does not keep trying')
})

test('log in with a QR code, from any account', async () => {
  const { api, until } = await startServer()
  await api('/api/link', { qr: true })
  const sock = fake.sockets.at(-1)
  sock.qr()
  assert.match((await until('the QR', (st) => st.wa.qr)).wa.qr, /^data:image\/png/)
  const count = fake.sockets.length
  sock.close(515)
  await waitFor('the second connection', () => fake.sockets.length > count && fake.sockets.at(-1).ev.listenerCount('connection.update'))
  fake.sockets.at(-1).open('447700900123:3@s.whatsapp.net')
  const s = await until('logged in', (st) => st.wa.connection === 'open')
  assert.equal(s.wa.me, jid('447700900123'))
  assert.equal(s.wa.qr, null)
})

test('log in with a code; a wrong number or a code that runs out says so, and a new code works', async () => {
  const { api, until } = await startServer()
  fake.pairing = async () => { throw new Error('bad number') }
  await api('/api/link', { phone: ME })
  fake.sockets.at(-1).qr()
  let s = await until('the error', (st) => st.wa.error)
  assert.equal(s.wa.connection, 'disconnected')
  assert.equal(s.wa.phone, ME, 'the number stays filled in')

  fake.pairing = null
  await api('/api/link', { phone: ME })
  fake.sockets.at(-1).qr()
  await until('a code', (st) => st.wa.pairingCode === 'ABCD1234')
  later(11)
  fake.sockets.at(-1).close(408)
  s = await until('the code to go away', (st) => !st.wa.pairingCode)
  assert.match(s.wa.error, /ran out/)

  await api('/api/link', { phone: ME })
  fake.sockets.at(-1).open()
  await until('logged in', (st) => st.wa.connection === 'open')
})

const nextSocket = async (count) => {
  await waitFor('a new connection', () => fake.sockets.length > count && fake.sockets.at(-1).ev.listenerCount('connection.update'), 9000)
  return fake.sockets.at(-1)
}

test('while he types the code in WhatsApp the connection drops, again and again: the same code stays and still works', async () => {
  const { api, state, until } = await startServer()
  await api('/api/link', { phone: ME })
  fake.sockets.at(-1).qr()
  await until('a code', (st) => st.wa.pairingCode)
  fake.codes = []
  const seen = []
  let watching = true
  const watch = (async () => { while (watching) { const { wa } = await state(); seen.push([wa.connection, wa.pairingCode, wa.error].join()); await pause(20) } })()
  for (const why of [428, 408, 503, undefined]) { // lost, timed out, server busy, no reason
    const count = fake.sockets.length
    fake.sockets.at(-1).close(why)
    const next = await nextSocket(count)
    next.qr()
    next.qr() // WhatsApp sends several: only one registration for each connection
    await pause(100)
  }
  watching = false
  await watch
  assert.deepEqual([...new Set(seen)], ['pairing,ABCD1234,'], 'the screen never changed')
  assert.deepEqual(fake.codes, Array(4).fill('ABCD1234'), 'registered again each time')

  let count = fake.sockets.length
  fake.sockets.at(-1).close(515) // accepted
  assert.equal((await state()).wa.finishing, true)
  ;(await nextSocket(count)).open()
  await until('logged in', (st) => st.wa.connection === 'open')
})

test('Android closes the app while he types the code: it opens again with the same code; an old one is forgotten', async () => {
  skew = 0 // the file's date is the real one
  const creds = { me: { id: ME + '@s.whatsapp.net' }, pairingCode: 'WXYZ5678' }
  const srv = await startServer({ loggedIn: true, creds })
  let { wa } = await srv.state()
  assert.deepEqual([wa.linking, wa.pairingCode, wa.phone], ['code', 'WXYZ5678', ME])
  fake.codes = []
  await waitFor('the connection', () => fake.sockets.at(-1).ev.listenerCount('connection.update'))
  fake.sockets.at(-1).qr()
  await waitFor('the code registered again', () => fake.codes[0] === 'WXYZ5678')

  later(11)
  const old = await startServer({ loggedIn: true, creds })
  await waitFor('the old login removed', () => !existsSync(join(old.dir, 'auth')))
  wa = (await old.state()).wa
  assert.deepEqual([wa.connection, wa.pairingCode], ['disconnected', null])
})

test('a new login started the moment the last one ends keeps its files', async () => {
  const { api, state, until, dir } = await startServer()
  for (let i = 0; i < 15; i++) {
    await api('/api/link', { phone: ME })
    fake.sockets.at(-1).qr()
    await until('a code', (st) => st.wa.pairingCode)
    later(11)
    fake.sockets.at(-1).close(408) // too old: this login is cleared away
    assert.equal((await api('/api/link', { phone: ME })).code, 200)
    fake.sockets.at(-1).qr()
    await until('the next code', (st) => st.wa.pairingCode)
    await pause(20)
    assert.equal((await state()).wa.error, null)
    assert.ok(existsSync(join(dir, 'auth', 'creds.json')), 'the new login is still saved')
  }
})

test('no internet while getting a code: it tries a few times, then says so', async () => {
  const { api, until } = await startServer()
  await api('/api/link', { phone: ME })
  for (let i = 0; i < 5; i++) {
    const count = fake.sockets.length
    fake.sockets.at(-1).close(428)
    if (i < 4) await nextSocket(count)
  }
  assert.match((await until('the error', (st) => st.wa.error)).wa.error, /Check the internet/)
})

test('an account that needs a passkey is told so', async () => {
  const { api, until } = await startServer()
  await api('/api/link', { phone: ME })
  fake.sockets.at(-1).ev.emit('connection.update', { passkeyRequired: true })
  assert.match((await until('the reason', (st) => st.wa.error)).wa.error, /passkey/)
})

test('switching account: log out, then log in with another number; the old contacts are gone', async () => {
  const srv = await linkedServer({ contacts: [{ id: jid('923005550001'), name: 'Ali' }] })
  assert.equal((await srv.state()).contacts.count, 1)
  await srv.api('/api/unlink', {})
  const s = await srv.state()
  assert.equal(s.contacts.count, 0)
  assert.equal(s.wa.connection, 'disconnected')
  assert.ok(!existsSync(join(srv.dir, 'auth')), 'nothing of the old login is left')
  await srv.api('/api/link', { phone: '923009998888' })
  fake.sockets.at(-1).open('923009998888:1@s.whatsapp.net')
  assert.equal((await srv.until('logged in', (st) => st.wa.connection === 'open')).wa.me, jid('923009998888'))
})

test('a banned number is explained, and the app does not keep knocking', async () => {
  for (const [code, says] of [[402, /banned this number for a while/], [403, /Request review/], [440, /in use somewhere else/]]) {
    const srv = await linkedServer()
    const count = fake.sockets.length
    srv.sock.close(code)
    assert.match((await srv.until('the reason', (st) => st.wa.error)).wa.error, says)
    await pause(2500)
    assert.equal(fake.sockets.length, count)
  }
})

test('a dropped connection comes back by itself', async () => {
  const srv = await linkedServer()
  const count = fake.sockets.length
  srv.sock.close(428)
  await waitFor('a new connection', () => fake.sockets.length > count && fake.sockets.at(-1).ev.listenerCount('connection.update'))
  fake.sockets.at(-1).open()
  await srv.until('back', (st) => st.wa.connection === 'open')
})

// ---------- staying logged in ----------

test('a login keeps its WhatsApp version when the connection drops and when the app restarts; refused as too old, it takes the new one', async () => {
  const srv = await linkedServer()
  fake.latest = [2, 3000, 1000] // WhatsApp brings out a new one
  let count = fake.sockets.length
  srv.sock.close(428)
  ;(await nextSocket(count)).open()
  await srv.until('back', (st) => st.wa.connection === 'open')
  assert.deepEqual(fake.versions.at(-1), [2, 3000, 999], 'after a drop')

  await pause(100)
  const creds = JSON.parse(await readFile(join(srv.dir, 'auth', 'creds.json'), 'utf8'))
  fake.latest = [2, 3000, 999]
  const again = await startServer({ loggedIn: true, creds: { ...creds, waVersion: [2, 3000, 998] } })
  await reconnect(again)
  assert.deepEqual(creds.waVersion, [2, 3000, 999], 'saved with the login')
  assert.deepEqual(fake.versions.at(-1), [2, 3000, 998], 'after a restart')

  count = fake.sockets.length
  fake.sockets.at(-1).close(405)
  ;(await nextSocket(count)).open()
  await again.until('back', (st) => st.wa.connection === 'open')
  assert.deepEqual(fake.versions.at(-1), [2, 3000, 999], 'after a refusal')
})

test('the app was closed while it saved the login: it opens logged in, from the copy before', async () => {
  for (const creds of ['', '{"account":{"det']) { // empty after the battery died, or cut off
    const srv = await startServer({ loggedIn: true, creds, backup: { account: {} } })
    assert.equal((await srv.state()).wa.connection, 'starting')
    await reconnect(srv)
    assert.ok(existsSync(join(srv.dir, 'auth')))
  }
  const srv = await startServer({ loggedIn: true, creds: '' })
  assert.match((await srv.state()).wa.error, /Could not read the saved login/)
  assert.ok(existsSync(join(srv.dir, 'auth', 'creds.json')), 'not thrown away')
})

test('a network that refuses the connection is not WhatsApp logging out or banning: it tries again and keeps the login', async () => {
  for (const code of [401, 403]) {
    const srv = await linkedServer()
    const count = fake.sockets.length
    srv.sock.close(code, { message: `WebSocket Error (Unexpected server response: ${code})` })
    const next = await nextSocket(count)
    assert.equal((await srv.state()).wa.connection, 'reconnecting')
    assert.ok(existsSync(join(srv.dir, 'auth', 'creds.json')))
    next.open()
    await srv.until('back', (st) => st.wa.connection === 'open')
  }
})

test('when WhatsApp itself logs the app out, the screen gives its reason', async () => {
  const srv = await linkedServer()
  srv.sock.close(401, { message: 'Stream Errored (conflict)', data: { tag: 'conflict', attrs: { type: 'device_removed' } } })
  const { wa } = await srv.until('the reason', (st) => st.wa.error)
  assert.match(wa.error, /logged the app out \(device_removed\)/)
  await waitFor('the old login removed', () => !existsSync(join(srv.dir, 'auth')))
})

// ---------- contacts ----------

test('the phone\'s saved contacts load after login, by name, however WhatsApp sends them, and survive a restart', async () => {
  const srv = await linkedServer({ contacts: [
    { id: jid('923005550002'), name: 'Sara' },
    { id: '777@lid', phoneNumber: jid('923005550001'), name: 'Ali' }, // a hidden id, with the number beside it
    { id: '888@lid', name: 'No number known' },
    { id: jid('923005550003'), notify: 'Not saved on the phone' },
    { id: '120363@g.us', name: 'A group' },
    { id: jid(ME), name: 'Me' }
  ] })
  srv.sock.ev.emit('messaging-history.set', { contacts: [{ id: jid('923005550004'), name: 'Bilal' }] })
  const list = async (s) => (await s.api('/api/contacts')).body.people.map((p) => [p.name, p.phone])
  const want = [['Ali', '923005550001'], ['Bilal', '923005550004'], ['Sara', '923005550002']]
  assert.deepEqual(await list(srv), want)
  await pause(300)
  const again = await startServer({ copyFrom: srv.dir })
  await reconnect(again)
  assert.deepEqual(await list(again), want)
})

test('a contacts file exported from the phone is read: old and new formats, Urdu names, photos, several numbers', async () => {
  const srv = await linkedServer()
  const text = [
    'BEGIN:VCARD', 'VERSION:2.1', 'FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=D8=B9=D9=84=', '=DB=8C', 'TEL;CELL:0300-5550001', 'TEL;HOME:+92 300 5550002', 'END:VCARD',
    'BEGIN:VCARD', 'VERSION:3.0', 'FN:Khan\\, Sara', 'item1.TEL;type=CELL:tel:+447700900123', 'PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQ', ' SkZJRg==', 'END:VCARD',
    'BEGIN:VCARD', 'FN:Rescue', 'TEL:1122', 'END:VCARD'
  ].join('\r\n')
  const res = await srv.api('/api/contacts/import', { text })
  assert.equal(res.code, 200, JSON.stringify(res.body))
  assert.equal(res.body.found, 3)
  const { people } = (await srv.api('/api/contacts')).body
  assert.deepEqual(Object.fromEntries(people.map((p) => [p.phone, p.name])), { 923005550001: '\u0639\u0644\u06cc', 923005550002: '\u0639\u0644\u06cc', 447700900123: 'Khan, Sara' })
  assert.equal((await srv.api('/api/contacts/import', { text: 'hello' })).code, 400)
})

test('contacts read by the Android app replace the earlier ones from the phone, and stay after switching account', async () => {
  const srv = await linkedServer({ contacts: [{ id: jid('923005550003'), name: 'From WhatsApp' }] })
  const load = (people) => srv.api('/api/contacts/import', { people })
  const names = async () => (await srv.api('/api/contacts')).body.people.map((p) => p.name)
  assert.equal((await load([{ name: 'Ali', phone: '0300 5550001' }, { name: 'Sara', phone: '+923005550002' }, { name: 'Rescue', phone: '1122' }])).body.found, 2)
  assert.deepEqual(await names(), ['Ali', 'From WhatsApp', 'Sara'])
  await load([{ name: 'Ali K', phone: '03005550001' }])
  assert.deepEqual(await names(), ['Ali K', 'From WhatsApp'], 'Sara was deleted on the phone')
  await srv.api('/api/unlink', {})
  assert.deepEqual(await names(), ['Ali K'])
})

// ---------- the access key ----------

test('a brand-new server makes a long access key that is hard to guess', async () => {
  const srv = await startServer({ newInstall: true })
  const key = (await readFile(join(srv.dir, 'data', 'key.txt'), 'utf8')).trim()
  assert.match(key, /^[a-f0-9]{32}$/, '32 random characters')
  assert.equal((await srv.api('/api/state', undefined, { 'x-key': key })).code, 200)
  assert.equal((await srv.api('/api/state')).code, 401, 'the test key does not open it')
})

test('someone guessing the key is locked out for 15 minutes after 10 wrong tries, even if a later guess is right', async () => {
  const srv = await startServer()
  // On the cloud, Caddy passes on who is asking; the server trusts that only from Caddy itself (this machine)
  const attacker = { 'x-forwarded-for': '203.0.113.7' }
  for (let i = 0; i < 10; i++) {
    assert.equal((await srv.api('/api/state', undefined, { ...attacker, 'x-key': 'guess' + i })).code, 401)
  }
  assert.equal((await srv.api('/api/state', undefined, { ...attacker, 'x-key': 'guess-again' })).code, 429)
  assert.equal((await srv.api('/api/state', undefined, attacker)).code, 429, 'a right guess during the lockout does not get in, so it reveals nothing')
  assert.equal((await srv.api('/api/state', undefined, { 'x-forwarded-for': '198.51.100.20' })).code, 200, 'the owner, from another address, is not locked out')
  later(16)
  assert.equal((await srv.api('/api/state', undefined, attacker)).code, 200, 'the lockout ends')
})

test('the address a visitor claims is ignored unless the request comes through Caddy on the same machine', async () => {
  const lan = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address
  if (!lan) return // this computer has no network address to come in on
  const srv = await startServer()
  const wrong = (n) => fetch(`http://${lan}:${srv.port}/api/state`, { headers: { 'x-key': 'bad' + n, 'x-forwarded-for': `198.51.100.${n}` } })
  for (let i = 0; i < 10; i++) assert.equal((await wrong(i)).status, 401)
  assert.equal((await wrong(99)).status, 429, 'changing the claimed address does not dodge the lockout')
})

// ---------- the design document ----------

test('DESIGN.md names every address the server answers, and every file it points to exists', async () => {
  const root = new URL('../', import.meta.url)
  const read = (f) => readFile(new URL(f, root), 'utf8')
  const design = await read('DESIGN.md')
  const paths = [...(await read('server.js')).matchAll(/path === '(\/api\/[a-z/]+)'/g)].map((m) => m[1])
  assert.ok(paths.length > 8)
  for (const p of paths) assert.ok(design.includes(p), `${p} is missing from DESIGN.md, section 6`)
  for (const [, f] of design.matchAll(/`((?:android|public|test)\/[\w./-]+\.\w+)`/g)) assert.ok(existsSync(new URL(f, root)), `${f} is in DESIGN.md but not in the project`)
  const code = (await read('server.js')) + await read('public/app.js') + await read('android/app/src/main/java/com/bulksender/app/MainActivity.java') + await read('android/app/src/main/java/com/bulksender/app/SenderService.java')
  for (const [, name] of design.matchAll(/`(\w+)\([a-z]*\)`/g)) assert.ok(code.includes(name), `${name}() is in DESIGN.md but not in the code`)
})

// ---------- the phone ----------

test('on a phone, temporary files go where Android allows them: /tmp does not exist there', async () => {
  const here = await mkdtemp(join(tmpdir(), 'phone-tmp-'))
  const code = "await import('./android/node18.js'); const { tmpdir } = await import('os'); console.log(tmpdir())"
  const { stdout } = await promisify(execFile)(process.execPath, ['-r', './android/like-phone.cjs', '--input-type=module', '-e', code],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env: { ...process.env, TMPDIR: here } })
  assert.equal(stdout.trim(), here)
})
