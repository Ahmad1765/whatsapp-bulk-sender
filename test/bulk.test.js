// Tests for bulk sending: a CSV of numbers and messages, sent one person at a time.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fake, jid, pause, startServer, reconnect, linkedServer } from './helpers.js'

const realNow = Date.now
let skew = 0
Date.now = () => realNow() + skew
const forward = (seconds) => { skew += seconds * 1000 }

const A = '923005550001'
const B = '923005550002'
const C = '923005550003'
const FAST = { BULK_GAP_SECONDS: '0', BULK_PER_DAY: '200' }
const SLOW = { BULK_GAP_SECONDS: '60', BULK_PER_DAY: '200' }

// Servers from earlier tests keep running and share the clock and the outbox, so their sends are stopped
const started = []
afterEach(async () => { for (const srv of started.splice(0)) await srv.api('/api/bulk/stop', {}) })

async function bulkServer (env = FAST) {
  const srv = await linkedServer({ env })
  started.push(srv)
  return { ...srv, start: (csv, message = '') => srv.api('/api/bulk/start', { csv, message, agreed: true }) }
}

test('each person in the CSV gets their own message, once', async () => {
  const srv = await bulkServer()
  const res = await srv.start(`${A},"Hi Ali, your order is ready"\n${B},Hi Sara\n`)
  assert.equal(res.code, 200, JSON.stringify(res.body))
  const s = await srv.until('done', (st) => st.bulk?.status === 'done')
  assert.deepEqual(fake.sent.map((m) => [m.jid, m.content.text]), [[jid(A), 'Hi Ali, your order is ready'], [jid(B), 'Hi Sara']])
  assert.equal(s.bulk.sent, 2)
})

test('the check reads real-life files: header, BOM, semicolons, quotes, line breaks, local numbers, duplicates, bad rows', async () => {
  const srv = await bulkServer()
  const csv = '﻿phone;message\r\n0300 5550001;"Line one\r\nsays ""hi"""\r\n3005550002;\r\n+92 300 5550003;Own text\r\n03005550003;Own text\r\n9.23001E+11;Broken by Excel\r\nabc;x\r\n\r\n'
  const { code, body } = await srv.api('/api/bulk/check', { csv, message: 'For everyone' })
  assert.equal(code, 200)
  assert.equal(body.total, 3)
  assert.equal(body.duplicates, 1)
  assert.deepEqual(body.sample, [
    { phone: A, text: 'Line one\nsays "hi"' }, { phone: B, text: 'For everyone' }, { phone: C, text: 'Own text' }
  ])
  assert.equal(body.bad.length, 2)
  assert.match(body.bad[0].why, /Excel/)
  assert.equal(fake.sent.length, 0, 'checking sends nothing')
})

test('refused: no agreement, no messages, an empty file, or a second send while one is going', async () => {
  const srv = await bulkServer(SLOW)
  assert.equal((await srv.api('/api/bulk/start', { csv: `${A},x`, message: '' })).code, 400)
  assert.equal((await srv.start(`${A}\n`)).code, 400, 'no message anywhere')
  assert.equal((await srv.start('')).code, 400)
  const both = await Promise.all([srv.start(`${A},x\n${B},x`), srv.start(`${A},x\n${B},x`)])
  assert.deepEqual(both.map((r) => r.code).sort(), [200, 409], 'a double tap starts one')
})

test('it waits between messages, and stops for the day at the daily limit', async () => {
  const noon = new Date(Date.now()); noon.setHours(36, 0, 0, 0) // tomorrow noon, so the test never crosses midnight halfway
  skew += noon - Date.now()
  const srv = await bulkServer({ BULK_GAP_SECONDS: '60', BULK_PER_DAY: '2' })
  await srv.start(`${A},x\n${B},x\n${C},x`)
  await srv.until('the first', (st) => st.bulk.sent === 1)
  await pause(1500)
  assert.equal(fake.sent.length, 1, 'the second waits its turn')
  forward(61)
  const s = await srv.until('the second', (st) => st.bulk.sent === 2)
  assert.equal(s.bulk.leftToday, 0)
  forward(61)
  await pause(1500)
  assert.equal(fake.sent.length, 2, 'the daily limit holds')
  forward(24 * 3600)
  await srv.until('the rest the next day', (st) => st.bulk.status === 'done')
  assert.equal(fake.sent.length, 3)
})

test('pause, resume and stop', async () => {
  const srv = await bulkServer(SLOW)
  await srv.start(`${A},x\n${B},x\n${C},x`)
  await srv.until('the first', (st) => st.bulk.sent === 1)
  await srv.api('/api/bulk/pause', {})
  forward(61)
  await pause(1500)
  assert.equal(fake.sent.length, 1)
  await srv.api('/api/bulk/resume', {})
  await srv.until('the second', (st) => st.bulk.sent === 2)
  await srv.api('/api/bulk/stop', {})
  forward(61)
  await pause(1500)
  assert.equal(fake.sent.length, 2)
  assert.equal((await srv.state()).bulk.status, 'stopped')
  assert.equal((await srv.api('/api/bulk/resume', {})).code, 409)
})

test('a number that is not on WhatsApp is listed, and the rest still go', async () => {
  const srv = await bulkServer()
  fake.notOnWhatsApp = [A]
  await srv.start(`${A},x\n${B},x`)
  const s = await srv.until('done', (st) => st.bulk?.status === 'done')
  assert.equal(s.bulk.sent, 1)
  assert.deepEqual(s.bulk.problems.map((p) => p.phone), [A])
  assert.match(s.bulk.problems[0].error, /Not on WhatsApp/)
})

test('when WhatsApp slows the number down, it pauses at once and nobody is skipped', async () => {
  const srv = await bulkServer()
  fake.send = async () => { throw new Error('rate-overlimit') }
  await srv.start(`${A},x\n${B},x`)
  const s = await srv.until('paused', (st) => st.bulk?.status === 'paused')
  assert.match(s.bulk.error, /slowing this number down/)
  assert.equal(s.bulk.left, 2)
  fake.send = null
  await srv.api('/api/bulk/resume', {})
  await srv.until('done', (st) => st.bulk.status === 'done')
  assert.equal(fake.sent.length, 2)
})

test('three failures in a row pause it, and Try again sends only to those', async () => {
  const srv = await bulkServer()
  fake.send = async () => { throw new Error('boom') }
  await srv.start(`${A},x\n${B},x\n${C},x\n923005550004,x`)
  const s = await srv.until('paused', (st) => st.bulk?.status === 'paused')
  assert.equal(s.bulk.failed, 3)
  assert.equal(s.bulk.left, 1)
  fake.send = null
  assert.equal((await srv.api('/api/bulk/retry', {})).code, 200)
  await srv.until('done', (st) => st.bulk.status === 'done')
  assert.equal(fake.sent.length, 4)
})

test('someone who replies STOP gets nothing more, now or in later sends', async () => {
  const srv = await bulkServer(SLOW)
  await srv.start(`${A},x\n${B},x`)
  await srv.until('the first', (st) => st.bulk.sent === 1)
  const says = (key, text) => srv.sock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key, message: { conversation: text } }] })
  says({ remoteJid: '777@lid', remoteJidAlt: jid(B) }, ' Stop. ') // WhatsApp often gives a hidden id, with the number beside it
  says({ remoteJid: jid(C) }, 'stop by the shop tomorrow?') // not an opt-out
  says({ remoteJid: jid(C), fromMe: true }, 'STOP')
  await pause(200)
  forward(61)
  await srv.until('done without B', (st) => st.bulk.status === 'done')
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(A)])
  const { body } = await srv.api('/api/bulk/check', { csv: `${B},x\n${C},x`, message: '' })
  assert.equal(body.optedOut, 1)
  assert.equal(body.total, 1)
})

test('after a restart it carries on, and a message cut off halfway is not sent twice', async () => {
  const first = await bulkServer(SLOW)
  await first.start(`${A},x\n${B},x\n${C},x`)
  await first.until('the first', (st) => st.bulk.sent === 1)
  await first.api('/api/bulk/pause', {}) // the old server keeps running inside the test, so hold it still
  await pause(300)
  const file = join(first.dir, 'data', 'bulk.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  saved.bulk.status = 'running'
  saved.bulk.rows[1].status = 'sending' // the power went out during B
  await writeFile(file, JSON.stringify(saved))
  const again = await startServer({ copyFrom: first.dir, env: FAST })
  await reconnect(again)
  const s = await again.until('done', (st) => st.bulk?.status === 'done')
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(A), jid(C)])
  assert.match(s.bulk.problems[0].error, /may or may not/)
})

test('unlinking pauses it, so it never carries on from another number by itself', async () => {
  const srv = await bulkServer(SLOW)
  await srv.start(`${A},x\n${B},x`)
  await srv.until('the first', (st) => st.bulk.sent === 1)
  await srv.api('/api/unlink', {})
  assert.equal((await srv.state()).bulk.status, 'paused')
})

test('people picked from the contacts get the message; together with a CSV, nobody gets the same one twice', async () => {
  const srv = await bulkServer()
  assert.equal((await srv.api('/api/bulk/check', { phones: [A], csv: '', message: ' ' })).code, 400, 'a message is needed')
  await srv.api('/api/bulk/start', { phones: [A, B], csv: `${B},\n${C},Just for you`, message: 'Hello', agreed: true })
  await srv.until('done', (st) => st.bulk?.status === 'done')
  assert.deepEqual(fake.sent.map((m) => [m.jid, m.content.text]).sort(), [[jid(A), 'Hello'], [jid(B), 'Hello'], [jid(C), 'Just for you']])
})

const upload = (srv, bytes, type, name) => fetch(`http://127.0.0.1:${srv.port}/api/media`, { method: 'POST', headers: { 'x-key': 'testkey', 'content-type': type, 'x-name': encodeURIComponent(name) }, body: bytes }).then(async (r) => ({ code: r.status, body: await r.json() }))

test('a photo, video or file goes to each person with their message; the kind follows what phones can show', async () => {
  const srv = await bulkServer()
  for (const [type, name, key] of [['image/jpeg', 'a.jpg', 'image'], ['video/mp4', 'b.mp4', 'video'], ['video/webm', 'c.webm', 'document'], ['application/pdf', '../../d.pdf', 'document']]) {
    fake.sent = []
    const { body: media } = await upload(srv, Buffer.from('content of ' + name), type, name)
    const res = await srv.api('/api/bulk/start', { phones: [A, B], message: key === 'video' ? '' : 'Look', link: 'shop.pk', media: { id: media.id, thumb: 'AAAA', width: 10.4, seconds: 3 }, agreed: true })
    assert.equal(res.code, 200, JSON.stringify(res.body))
    await srv.until(name + ' sent', (st) => st.bulk.status === 'done' && st.bulk.sent === 2)
    const { content } = fake.sent[1]
    assert.equal(await readFile(content[key].url, 'utf8'), 'content of ' + name)
    assert.equal(content.caption, (key === 'video' ? '' : 'Look\n\n') + 'https://shop.pk')
    if (key === 'document') assert.ok(!/[\\/]/.test(content.fileName))
  }
})

test('refused: a file nobody added, an empty one, one over 64 MB, and links that are not links', async () => {
  const srv = await bulkServer()
  assert.equal((await srv.api('/api/bulk/start', { phones: [A], media: { id: '../key.txt' }, agreed: true })).code, 400)
  assert.equal((await upload(srv, Buffer.alloc(0), 'image/jpeg', 'x')).code, 400)
  for (const link of ['hello', 'javascript:alert(1)', 'https://a b.pk']) assert.equal((await srv.api('/api/bulk/check', { phones: [A], link })).code, 400, link)
  const big = await upload(srv, Buffer.alloc(65 * 1024 * 1024), 'video/mp4', 'x').catch(() => ({ code: 413 })) // it may hang up before the end
  assert.equal(big.code, 413)
})

test('delivered and read are counted from what WhatsApp reports', async () => {
  const srv = await bulkServer()
  await srv.start(`${A},x\n${B},x`)
  await srv.until('done', (st) => st.bulk?.status === 'done')
  const ids = [fake.msgCount - 1, fake.msgCount].map((n) => 'MSG' + n)
  const report = (id, status) => srv.sock.ev.emit('messages.update', [{ key: { id }, update: { status } }])
  report(ids[0], 3); report(ids[0], 4); report(ids[0], 3); report(ids[1], 3); report('OTHER', 4)
  const { bulk } = await srv.state()
  assert.deepEqual([bulk.read, bulk.delivered], [1, 1])
})

// ---------- the automatic speed ----------

const AUTO = { BULK_GAP_SECONDS: '', BULK_PER_DAY: '' } // as installed, with nothing set
const many = (n) => Array.from({ length: n }, (_, i) => String(923100000000 + i))
// Starts from a saved day, as if all of this happened before
async function onDay (first, day, rows, extra = {}) {
  await first.api('/api/bulk/stop', {})
  await pause(300)
  const file = join(first.dir, 'data', 'bulk.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  const status = rows.some((r) => r.status === 'waiting') ? 'running' : 'done'
  await writeFile(file, JSON.stringify({ ...saved, day: { ...saved.day, ...day }, bulk: { id: 'a', createdAt: 1, status, error: null, rows }, ...extra }))
  fake.sent = []
  const srv = await startServer({ copyFrom: first.dir, env: AUTO })
  started.push(srv)
  await reconnect(srv)
  return srv
}

test('automatic: starts at 100, doubles after a good full day, halves after a bad one, stays between 50 and 1,000', async () => {
  const first = await bulkServer(AUTO)
  const { pace } = await first.state()
  assert.deepEqual([pace.auto, pace.gap, pace.perDay, pace.leftToday], [true, 10, 100, 100])
  const good = { day: 'yesterday', limit: 100, count: 100, delivered: 90, stops: 1, trouble: false }
  for (const [what, day, want] of [
    ['a good day', good, 200], ['at the top', { ...good, limit: 1000, count: 1000, delivered: 950 }, 1000],
    ['a small send proves nothing', { ...good, count: 10, delivered: 10, stops: 0 }, 100], ['no sends', { ...good, count: 0, delivered: 0, stops: 0 }, 100],
    ['many do not arrive', { ...good, delivered: 40 }, 50], ['people reply STOP', { ...good, stops: 5 }, 50],
    ['WhatsApp slowed it down', { ...good, trouble: true, limit: 400 }, 200], ['never under 50', { ...good, trouble: true, limit: 50 }, 50]
  ]) assert.equal((await (await onDay(first, day, [{ phone: A, text: 'x', status: 'sent', at: 1 }])).state()).pace.perDay, want, what)
})

test('another account starts at 100 again; the same one keeps its limit', async () => {
  const first = await bulkServer(AUTO)
  const srv = await onDay(first, { day: new Date(Date.now()).toDateString(), limit: 800, count: 20 }, [{ phone: A, text: 'x', status: 'sent', at: 1 }])
  assert.equal((await srv.state()).pace.leftToday, 780)
  await srv.api('/api/unlink', {})
  await srv.api('/api/link', { phone: '923009998888' })
  fake.sockets.at(-1).open('923009998888:1@s.whatsapp.net')
  await srv.until('logged in', (st) => st.wa.connection === 'open')
  assert.equal((await srv.state()).pace.leftToday, 100)
})

test('people who have written to him get it first', async () => {
  const srv = await bulkServer()
  srv.sock.ev.emit('messaging-history.set', { contacts: [], messages: [{ key: { remoteJid: jid(C) } }, { key: { remoteJid: jid(A), fromMe: true } }] })
  srv.sock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: jid(B) }, message: { conversation: 'Is the shop open?' } }] })
  await pause(200)
  await srv.start(`${A},x\n${B},x\n${C},x`)
  await srv.until('done', (st) => st.bulk?.status === 'done')
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(B), jid(C), jid(A)])
})

test('it stops by itself when people reply STOP or messages stop arriving, and Resume carries on', async () => {
  const first = await bulkServer(AUTO)
  const hourAgo = Date.now() - 3600 * 1000
  const day = { day: new Date(Date.now()).toDateString(), limit: 1000, count: 40 }
  const sent = (ack) => many(40).map((phone) => ({ phone, text: 'x', status: 'sent', at: hourAgo, ack }))
  const next = { phone: A, text: 'x', status: 'waiting' }

  let srv = await onDay(first, day, [...sent(null), next])
  let s = await srv.until('the pause', (st) => st.bulk.status === 'paused')
  assert.match(s.bulk.error, /Fewer than half/)
  assert.equal(fake.sent.length, 0)
  await srv.api('/api/bulk/resume', {})
  await srv.until('done', (st) => st.bulk.status === 'done')
  assert.equal(fake.sent.length, 1)

  srv = await onDay(first, day, [...sent('read'), next], { optOuts: many(3) })
  s = await srv.until('the pause', (st) => st.bulk.status === 'paused')
  assert.match(s.bulk.error, /3 people replied STOP/)

  srv = await onDay(first, day, [...sent('delivered'), next], { optOuts: [] })
  await srv.until('done, as all is well', (st) => st.bulk.status === 'done')
})

test('new people have their own small limit, and people who wrote before still go', async () => {
  const first = await bulkServer(AUTO)
  const today = new Date(Date.now()).toDateString()
  const rows = [A, B, C].map((phone) => ({ phone, text: 'x', status: 'waiting' }))
  let srv = await onDay(first, { day: today, freshLimit: 20, fresh: 20, count: 20 }, rows, { known: [C] })
  await srv.until('the known one', (st) => st.bulk.sent === 1)
  forward(11)
  await pause(1500)
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(C)], 'the new people wait for tomorrow')
  assert.equal((await srv.state()).bulk.leftToday, 0)

  const good = { day: 'yesterday', count: 20, fresh: 20, delivered: 18, stops: 0, trouble: false }
  for (const [day, want] of [[{ ...good, freshLimit: 20 }, 30], [{ ...good, freshLimit: 50, count: 50, fresh: 50, delivered: 45 }, 50], [{ ...good, freshLimit: 20, trouble: true }, 10]]) {
    srv = await onDay(first, day, [{ phone: A, text: 'x', status: 'sent', at: 1 }])
    assert.equal((await srv.state()).pace.freshPerDay, want)
  }
})

test('when WhatsApp refuses a message afterwards (463), it is not counted as sent, and everything stops until the lock ends', async () => {
  const srv = await bulkServer()
  await srv.start(`${A},x`)
  await srv.until('done', (st) => st.bulk?.status === 'done')
  const ends = new Date(Date.now() + 3 * 3600 * 1000)
  srv.sock.ev.emit('connection.update', { reachoutTimeLock: { isActive: true, timeEnforcementEnds: ends } })
  srv.sock.ev.emit('messages.update', [{ key: { id: 'MSG' + fake.msgCount }, update: { status: 0, messageStubParameters: ['463', 'text'] } }])
  let s = await srv.state()
  assert.deepEqual([s.bulk.status, s.bulk.sent, s.bulk.left], ['paused', 0, 1])
  assert.match(s.bulk.error, /stopped this number from starting new chats until/)
  assert.equal(s.lockUntil, ends.getTime())
  assert.equal((await srv.api('/api/bulk/resume', {})).code, 409, 'not even by hand')
  forward(3 * 3600 + 1)
  assert.equal((await srv.api('/api/bulk/resume', {})).code, 200)
  s = await srv.until('sent after the lock', (st) => st.bulk.status === 'done')
  assert.equal(s.bulk.sent, 1)
})

test('a lock found at login blocks a new send, and a quota from WhatsApp is respected', async () => {
  const srv = await bulkServer()
  srv.sock.ev.emit('message-capping.update', { total_quota: 5, used_quota: 4 })
  await srv.start(`${A},x\n${B},x`)
  await srv.until('one', (st) => st.bulk.sent === 1)
  await pause(1500)
  assert.equal(fake.sent.length, 1)
  await srv.api('/api/bulk/stop', {})
  srv.sock.ev.emit('connection.update', { reachoutTimeLock: { isActive: true, timeEnforcementEnds: new Date(Date.now() + 3600 * 1000) } })
  assert.equal((await srv.start(`${A},x`)).code, 409)
})

test('the wait and the daily limit can be changed to a listed value, and are kept after a restart', async () => {
  const srv = await bulkServer()
  assert.equal((await srv.api('/api/pace', { gap: 1 })).code, 400)
  assert.equal((await srv.api('/api/pace', { gap: 60, perDay: 50 })).code, 200)
  await pause(300)
  const again = await startServer({ copyFrom: srv.dir })
  const { pace } = await again.state()
  assert.deepEqual([pace.gap, pace.perDay], [60, 50])
})
