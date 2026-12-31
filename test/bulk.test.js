// Tests for bulk sending: a CSV of numbers and messages, sent one person at a time.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fake, ME, jid, pause, startServer, reconnect, linkedServer } from './helpers.js'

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
  const late = new Date(Date.now()); late.setHours(23, 50, 0, 0) // so midnight comes 10 minutes after the start
  skew += late - Date.now() + 24 * 3600 * 1000
  const srv = await bulkServer({ BULK_GAP_SECONDS: '60', BULK_PER_DAY: '2' })
  await srv.start(`${A},x\n${B},x\n${C},x`)
  await srv.until('the first', (st) => st.bulk.sent === 1)
  await pause(1500)
  assert.equal(fake.sent.length, 1, 'the second waits its turn')
  forward(71)
  const s = await srv.until('the second', (st) => st.bulk.sent === 2)
  assert.equal(s.bulk.leftToday, 0)
  forward(71)
  await pause(1500)
  assert.equal(fake.sent.length, 2, 'the daily limit holds')
  forward(30 * 60)
  await pause(1500)
  assert.equal(fake.sent.length, 2, 'and midnight does not give a second full limit within the hour')
  const { bulk } = await srv.state()
  const wait = (bulk.resumesAt - Date.now()) / 3600000
  assert.ok(wait > 23 && wait < 24, 'the screens know when it carries on: ' + wait)
  forward(24 * 3600)
  await srv.until('the rest the next day', (st) => st.bulk.status === 'done')
  assert.equal(fake.sent.length, 3)
})

test('pause, resume and stop', async () => {
  const srv = await bulkServer(SLOW)
  await srv.start(`${A},x\n${B},x\n${C},x`)
  await srv.until('the first', (st) => st.bulk.sent === 1)
  await srv.api('/api/bulk/pause', {})
  forward(71)
  await pause(1500)
  assert.equal(fake.sent.length, 1)
  await srv.api('/api/bulk/resume', {})
  await srv.until('the second', (st) => st.bulk.sent === 2)
  await srv.api('/api/bulk/stop', {})
  forward(71)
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
  forward(71)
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
const YESTERDAY = () => Date.now() - 25 * 3600 * 1000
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

test('automatic: starts at 250, doubles after a good full day, halves after a bad one, stays between 50 and 1,000', async () => {
  const first = await bulkServer(AUTO)
  const { pace } = await first.state()
  assert.deepEqual([pace.auto, pace.gap, pace.perDay, pace.leftToday], [true, 36, 250, 250])
  const good = { since: YESTERDAY(), limit: 100, count: 100, delivered: 90, stops: 1, trouble: false }
  for (const [what, day, want] of [
    ['a good day', good, 200], ['at the top', { ...good, limit: 1000, count: 1000, delivered: 950 }, 1000],
    ['a small send proves nothing', { ...good, count: 10, delivered: 10, stops: 0 }, 100], ['no sends', { ...good, count: 0, delivered: 0, stops: 0 }, 100],
    ['many do not arrive', { ...good, delivered: 40 }, 50], ['people reply STOP', { ...good, stops: 5 }, 50],
    ['WhatsApp slowed it down', { ...good, trouble: true, limit: 400 }, 200], ['never under 50', { ...good, trouble: true, limit: 50 }, 50]
  ]) assert.equal((await (await onDay(first, day, [{ phone: A, text: 'x', status: 'sent', at: 1 }])).state()).pace.perDay, want, what)
})

test('another account starts at 250 again; the same one keeps its limit', async () => {
  const first = await bulkServer(AUTO)
  const srv = await onDay(first, { since: Date.now() - 3600 * 1000, limit: 800, count: 20 }, [{ phone: A, text: 'x', status: 'sent', at: 1 }])
  assert.equal((await srv.state()).pace.leftToday, 780)
  await srv.api('/api/unlink', {})
  await srv.api('/api/link', { phone: '923009998888' })
  fake.sockets.at(-1).open('923009998888:1@s.whatsapp.net')
  await srv.until('logged in', (st) => st.wa.connection === 'open')
  assert.equal((await srv.state()).pace.leftToday, 250)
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
  const day = { since: hourAgo, limit: 1000, count: 40 }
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
  const since = Date.now() - 3600 * 1000
  const rows = [A, B, C].map((phone) => ({ phone, text: 'x', status: 'waiting' }))
  let srv = await onDay(first, { since, freshLimit: 20, fresh: 20, count: 20 }, rows, { known: [C] })
  await srv.until('the known one', (st) => st.bulk.sent === 1)
  forward(43)
  await pause(1500)
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(C)], 'the new people wait for tomorrow')
  assert.equal((await srv.state()).bulk.leftToday, 0)

  const good = { since: YESTERDAY(), count: 20, fresh: 20, delivered: 18, stops: 0, trouble: false }
  for (const [day, want] of [[{ ...good, freshLimit: 20 }, 30], [{ ...good, freshLimit: 50, count: 50, fresh: 50, delivered: 45 }, 50], [{ ...good, freshLimit: 20, trouble: true }, 10]]) {
    srv = await onDay(first, day, [{ phone: A, text: 'x', status: 'sent', at: 1 }])
    assert.equal((await srv.state()).pace.freshPerDay, want)
  }
})

test('when WhatsApp refuses a message afterwards (463), it is not counted as sent, and everything stops until the lock ends', async () => {
  const srv = await bulkServer()
  wrote(srv, A) // people who never wrote wait a week after this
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

// ---------- who gets it: numbers not on WhatsApp first out, then people who wrote, then new people ----------

const wrote = (srv, ...phones) => { for (const p of phones) (srv.sock || fake.sockets.at(-1)).ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: jid(p) }, message: { conversation: 'Hello' } }] }) }
const list = (phones) => phones.map((p) => p + ',x').join('\n')

test('all numbers are checked together before the first message, and the ones not on WhatsApp are taken out', async () => {
  const srv = await bulkServer()
  const all = many(60)
  fake.notOnWhatsApp = all.filter((_, i) => i % 3 === 0)
  let checkedBefore
  fake.send = async () => { checkedBefore ??= fake.checks.flat().length }
  await srv.start(list(all))
  let s = await srv.until('checking', (st) => st.bulk.checking)
  assert.equal(s.bulk.sent, 0)
  forward(5)
  s = await srv.until('the first message', (st) => st.bulk.sent >= 1)
  assert.equal(checkedBefore, 60, 'nothing goes out before every number is checked')
  assert.deepEqual(fake.checks.map((c) => c.length), [50, 10], 'in groups, not one by one')
  assert.deepEqual([s.bulk.invalid, s.bulk.checking], [20, 0])
  assert.ok(s.bulk.recent.every((r) => r.status !== 'invalid'), 'and they do not fill the list of who just got it')
  await srv.api('/api/bulk/stop', {})
})

test('a number WhatsApp writes in another way is not taken for one without WhatsApp, and its STOP counts', async () => {
  const srv = await bulkServer()
  const [asked, own] = ['5511987654321', '551187654321']
  fake.otherJid = { [asked]: own }
  await srv.start(list([A, asked, B]))
  await srv.until('A checked', (st) => st.bulk.checking < 3)
  forward(5); await pause(1200); forward(5)
  await srv.until('done', (st) => st.bulk.status === 'done')
  assert.deepEqual(fake.sent.map((m) => m.jid).sort(), [jid(A), jid(B), jid(own)].sort())
  srv.sock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: jid(own) }, message: { conversation: 'STOP' } }] })
  await pause(200)
  fake.sent = []
  await srv.start(list([asked]))
  await srv.until('done', (st) => st.bulk.status === 'done')
  assert.equal(fake.sent.length, 0)
})

test('who wrote before is found in every form WhatsApp gives it, and one broken chat does not lose the rest', async () => {
  const people = many(6)
  const srv = await bulkServer(AUTO)
  fake.numbers = { '1@lid': jid(people[1]), '9@lid': new Error('broken') }
  srv.sock.ev.emit('messaging-history.set', {
    contacts: [],
    chats: [
      { id: '2@lid', pnJid: jid(people[2]) }, // the number is only beside the chat
      { id: jid(people[3]), tcToken: Buffer.from('t') }, // no message left, but WhatsApp's own mark that this chat is not new
      { id: jid(people[5]) } // he wrote, they never answered
    ],
    messages: [
      { key: { remoteJid: '9@lid' } }, { key: { remoteJid: jid(people[0]) } }, { key: { remoteJid: '1@lid' } }, { key: { remoteJid: '2@lid' } },
      { key: { remoteJid: jid(people[5]), fromMe: true } }, { key: { remoteJid: jid(people[5]) }, messageStubType: 1 } // "messages are encrypted", not from a person
    ]
  })
  await pause(300)
  const { body } = await srv.api('/api/bulk/check', { phones: people, message: 'x' })
  assert.equal(body.fresh, 2, 'only the one who never answered and the one nobody knows')
})

test('an account that was logged in before this version: who wrote is read from the saved login', async () => {
  const first = await bulkServer(AUTO)
  await first.api('/api/bulk/stop', {})
  await pause(300)
  const srv = await startServer({ copyFrom: first.dir, env: AUTO })
  fake.tokens = { [jid(A)]: { token: Buffer.from('t') }, '5@lid': { token: Buffer.from('t') }, [jid(C)]: { token: Buffer.alloc(0), senderTimestamp: 1 } } // C: only he wrote
  fake.numbers = { '5@lid': jid(B) }
  await reconnect(srv)
  await pause(300)
  assert.equal((await srv.api('/api/bulk/check', { phones: [A, B, C], message: 'x' })).body.fresh, 1)
})

test('100 to people who wrote and 20 to new people, then it stops until the next day; an answer moves someone to the front', async () => {
  const first = await bulkServer(AUTO)
  const [wrote, wrote2, fresh, fresh2] = many(4)
  const rows = [wrote, wrote2, fresh, fresh2].map((phone) => ({ phone, text: 'x', status: 'waiting' }))
  const srv = await onDay(first, { since: Date.now() - 1000, limit: 100, freshLimit: 20, count: 118, fresh: 19 }, rows, { known: [wrote, wrote2] })
  await srv.until('the last known one', (st) => st.bulk.sent === 1)
  forward(43)
  await srv.until('the last new one', (st) => st.bulk.sent === 2)
  for (let i = 0; i < 3; i++) { forward(3600); await pause(1100) }
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(wrote), jid(fresh)], '120, and nothing after it')
  assert.equal((await srv.state()).bulk.leftToday, 0)
  fake.sockets.at(-1).ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: jid(fresh2) }, message: { conversation: 'Hello' } }] })
  await srv.api('/api/bulk/stop', {})
  await srv.api('/api/bulk/start', { csv: list([wrote]), agreed: true })
  await pause(1500)
  assert.equal(fake.sent.length, 2, 'a new send does not get around it')
  await srv.api('/api/bulk/stop', {})
})

test('logging in to another account and back does not give the first one a new day', async () => {
  const srv = await bulkServer({ BULK_GAP_SECONDS: '0', BULK_PER_DAY: '1' })
  await srv.start(list([A]))
  await srv.until('done', (st) => st.bulk?.status === 'done')
  for (const [me, left] of [['923009998888', 1], [ME, 0]]) {
    await srv.api('/api/unlink', {})
    await srv.api('/api/link', { phone: me })
    fake.sockets.at(-1).open(me + ':1@s.whatsapp.net')
    assert.equal((await srv.until('logged in', (st) => st.wa.connection === 'open')).pace.leftToday, left)
  }
})

test('WhatsApp allows no more new chats today: it asks again the next day instead of waiting forever', async () => {
  const srv = await bulkServer(AUTO)
  srv.sock.ev.emit('message-capping.update', { total_quota: 5, used_quota: 5 })
  await srv.start(list([A]))
  await srv.until('the limit', (st) => st.bulk.resumesAt)
  await pause(1500)
  assert.equal(fake.sent.length, 0)
  fake.quota = { total_quota: 5, used_quota: 0 }
  forward(24 * 3600 + 5)
  await srv.until('done', (st) => st.bulk.status === 'done')
})

test('the limit doubles on the same day once the last ones arrived well and had 10 minutes to answer, up to 1,000', async () => {
  const first = await bulkServer(AUTO)
  const rows = many(3).map((phone) => ({ phone, text: 'x', status: 'waiting', jid: jid(phone) }))
  const day = { limit: 100, count: 99, delivered: 85, stops: 1, trouble: false }
  let srv
  const go = async (more = {}) => {
    await srv?.api('/api/bulk/stop', {}) // they share the outbox
    const next = await onDay(first, { since: Date.now() - 1000, ...day, ...more }, rows, { known: many(3), lastAt: 0 })
    await next.until('the last of this step', (st) => st.bulk.sent === 1)
    return next
  }
  srv = await go()
  forward(60); await pause(1500)
  let s = await srv.state()
  assert.deepEqual([s.pace.perDay, fake.sent.length], [100, 1], 'not before people could answer')
  assert.deepEqual(s.bulk.proof, { arrived: 85, needed: 80 })
  assert.equal(s.bulk.leftToday, 1, 'the phone stays awake for it')
  forward(600)
  s = await srv.until('the next step', (st) => st.bulk.sent === 2)
  assert.deepEqual([s.pace.perDay, s.bulk.proof], [200, null])

  for (const [what, bad] of [['too few arrived', { delivered: 60 }], ['too many STOPs', { stops: 3 }], ['WhatsApp warned', { trouble: true }]]) {
    srv = await go(bad)
    forward(660); await pause(1500)
    assert.deepEqual([(await srv.state()).pace.perDay, fake.sent.length], [100, 1], what)
    forward(2 * 3600); await pause(100)
    s = await srv.state()
    assert.deepEqual([s.bulk.leftToday, s.bulk.proof], [0, null], 'then it is done for today')
  }
  for (const limit of [1000, 2500]) { // 2,500 was allowed in 1.12 and 1.13
    srv = await go({ limit, count: 999, delivered: 950 })
    forward(660); await pause(1500)
    assert.deepEqual([(await srv.state()).pace.perDay, fake.sent.length], [1000, 1], 'the most in a day')
  }
})

test('of the people who wrote, whoever wrote last gets it first; a list saved by an earlier version still counts', async () => {
  const srv = await bulkServer()
  srv.sock.ev.emit('messaging-history.set', {
    contacts: [], chats: [{ id: jid(B), tcToken: Buffer.from('t'), conversationTimestamp: 300 }],
    messages: [{ key: { remoteJid: jid(A) }, messageTimestamp: 100 }, { key: { remoteJid: jid(C) }, messageTimestamp: 200 }, { key: { remoteJid: jid(C) }, messageTimestamp: 50 }]
  })
  await pause(200)
  await srv.start(list([many(1)[0], A, B, C]))
  await srv.until('done', (st) => st.bulk?.status === 'done')
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(B), jid(C), jid(A), jid(many(1)[0])])
  const old = await onDay(srv, {}, [{ phone: A, text: 'x', status: 'sent', at: 1 }], { known: [A, B] })
  assert.equal((await old.api('/api/bulk/check', { phones: [A, B, C], message: 'x' })).body.fresh, 1)
})

// ---------- the night ----------

test('nothing goes out from 11:30 pm to 6 am: it stops at 11:30, says when it carries on, and does so by itself', async () => {
  const clock = (h, m) => { const d = new Date(Date.now()); if (d.getHours() * 60 + d.getMinutes() >= h * 60 + m) d.setDate(d.getDate() + 1); d.setHours(h, m, 0, 0); skew += d - Date.now() }
  clock(23, 28)
  const srv = await bulkServer({ BULK_GAP_SECONDS: '60', BULK_PER_DAY: '200', BULK_QUIET_HOURS: '' })
  await srv.start(list([A, B, C]))
  await srv.until('the first', (st) => st.bulk.sent === 1)
  clock(23, 30)
  await pause(1500)
  let s = await srv.state()
  assert.deepEqual([fake.sent.length, s.bulk.status, s.bulk.leftToday, s.bulk.night], [1, 'running', 0, true])
  const wakes = new Date(s.bulk.resumesAt)
  assert.deepEqual([wakes.getHours(), wakes.getMinutes(), wakes.getDate() !== new Date(Date.now()).getDate()], [6, 0, true])
  assert.equal((await srv.api('/api/test', { message: 'x' })).code, 200, 'a test to his own number may go')
  clock(5, 58)
  await pause(1500)
  s = await srv.state()
  assert.deepEqual([fake.sent.length, new Date(s.bulk.resumesAt).getDate()], [2, new Date(Date.now()).getDate()], 'only the test went; today at 6')
  clock(6, 0)
  s = await srv.until('the second', (st) => st.bulk.sent === 2)
  assert.equal(s.bulk.night, false)
})

test("today's limit and the night together: it carries on when both are over", async () => {
  const d = new Date(Date.now()); d.setDate(d.getDate() + 1); d.setHours(12, 0, 0, 0); skew += d - Date.now()
  const srv = await bulkServer({ BULK_GAP_SECONDS: '0', BULK_PER_DAY: '1', BULK_QUIET_HOURS: '' })
  await srv.start(list([A, B]))
  await srv.until('the limit', (st) => st.bulk.resumesAt)
  forward(12 * 3600) // midnight
  const { resumesAt } = (await srv.state()).bulk
  assert.equal(new Date(resumesAt).getHours(), 12, 'not at 6, as the limit lasts until noon')
})

// ---------- edge cases ----------

test('the internet drops during a send: nobody is marked failed or sent twice, and it carries on by itself', async () => {
  const srv = await bulkServer()
  const closed = () => Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } })
  let drops = 0
  fake.send = async () => { if (drops < 4) { drops++; throw closed() } }
  await srv.start(list([A, B]))
  await srv.until('done', (st) => st.bulk.status === 'done', 12000)
  assert.equal(drops, 4)
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(A), jid(B)])
})

test('numbers as people really write them; ones that cannot be right are listed, not sent to', async () => {
  const srv = await bulkServer()
  const good = ['+92 (0)300 5550001', '0092-300-5550001', '\u0660\u0663\u0660\u0660\u0665\u0665\u0665\u0660\u0660\u0660\u0661', '\u06f0\u06f3\u06f0\u06f0\u06f5\u06f5\u06f5\u06f0\u06f0\u06f0\u06f1']
  let { body } = await srv.api('/api/bulk/check', { csv: good.join(',x\n') + ',x' })
  assert.deepEqual([body.total, body.duplicates, body.sample[0]?.phone], [1, 3, A], JSON.stringify(body.bad))
  body = (await srv.api('/api/bulk/check', { csv: `042 35761234,x\n050 1234567,x\n${A},${'y'.repeat(4001)}` })).body
  assert.equal(body.total, 0)
  assert.match(body.bad[0].why, /country code/)
  assert.match(body.bad[2].why, /4,000/)
})

test('STOP in the words people really use, in English, Roman Urdu and Urdu; other messages are not taken for it', async () => {
  const srv = await bulkServer()
  const says = (text) => many(100).slice(0, text.length).forEach((phone, i) => srv.sock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: jid(phone) }, message: { conversation: text[i] } }] }))
  const left = async (n) => (await srv.api('/api/bulk/check', { phones: many(n), message: 'x' })).body.optedOut
  const others = ['stop by the shop tomorrow?', 'When does the sale stop', 'dukan band hai?', 'Shop kab band karte ho', 'please remove one item', 'cancel my order', 'دکان بند ہے؟', 'message kar do', 'mat bhejo abhi, kal bhejna', 'I will not stop buying', 'Do not send the red one', 'ok', '']
  says(others)
  await pause(300)
  assert.equal(await left(others.length), 0)
  const stops = ['STOP', 'stop!!', 'Please stop', 'stop plz 🙏', 'Stop it', 'Stop sending me messages', 'stop messaging me', "Don't message me", 'do not send me messages again', 'No more messages please', 'Unsubscribe me', 'remove me from your list',
    'band karo', 'Band kar do bhai', 'yeh band karein', 'message band karo', 'msg bhejna band kro', 'mujhe message mat karo', 'message na bhejo', 'mat bhejo', 'msgs mat bhejen please',
    'بند کرو', 'بند کریں۔', 'پلیز بند کر دیں', 'میسج مت بھیجو', 'مجھے میسج نہ کریں', 'پیغام بھیجنا بند کریں', 'سٹاپ']
  says(stops)
  await pause(300)
  for (let i = 0; i < stops.length; i++) assert.equal(await left(i + 1), i + 1, stops[i])
})

test('STOP is heard in a chat with disappearing messages too', async () => {
  const srv = await bulkServer()
  srv.sock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: jid(A) }, message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'Stop' } } } } }] })
  await pause(200)
  assert.equal((await srv.api('/api/bulk/check', { csv: list([A]) })).body.optedOut, 1)
})

// ---------- link previews ----------

async function site (pages) {
  const { createServer } = await import('node:http')
  const web = createServer((req, res) => {
    const page = pages[req.url]
    if (!page) { res.writeHead(404); return res.end() }
    res.writeHead(200, { 'content-type': page.type || 'text/html' }); res.end(page.body || page)
  })
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + web.address().port, close: () => web.close() }
}

test('a link brings its title, text and picture, from the page itself', async () => {
  const srv = await bulkServer()
  const web = await site({
    '/shop': `<html><head><title>Plain</title><meta content='Ali&#39;s &amp; Sons' property="og:title"><meta name="description" content="Fresh &quot;stock&quot;"><meta property="og:image" content="/pic.png"></head></html>`,
    '/plain': '<title> Only a\n title </title>', '/none': '<p>hello</p>', '/pic.png': { type: 'image/png', body: Buffer.from('png') }
  })
  const ask = async (link) => (await srv.api('/api/preview', { link })).body
  assert.deepEqual(await ask(web.url + '/shop'), { link: web.url + '/shop', title: "Ali's & Sons", description: 'Fresh "stock"', image: 'data:image/png;base64,' + Buffer.from('png').toString('base64') })
  assert.equal((await ask(web.url + '/plain')).title, 'Only a title')
  for (const link of [web.url + '/none', web.url + '/missing', 'http://127.0.0.1:1/']) assert.equal(await ask(link), null, link)
  web.close()
})

test('the preview goes out with the message, but only with the link it belongs to', async () => {
  const srv = await bulkServer()
  const link = 'https://yourshop.pk/new'
  const preview = { link, title: 'New stock', description: 'Come and see', thumb: Buffer.from('jpeg').toString('base64') }
  const { body } = await srv.api('/api/bulk/check', { phones: [A], message: 'Look: ' + link + '.' })
  assert.equal(body.link, link, 'found in the message, without the full stop')
  await srv.api('/api/bulk/start', { csv: `${A},Look: ${link}.\n${B},See https://yourshop.pk/new/other\n${C},No link`, preview, agreed: true })
  await srv.until('done', (st) => st.bulk?.status === 'done')
  const [a, b, c] = [A, B, C].map((p) => fake.sent.find((m) => m.jid === jid(p)).content.linkPreview)
  assert.deepEqual({ ...a, jpegThumbnail: String(a.jpegThumbnail) }, { 'canonical-url': link, 'matched-text': link, title: 'New stock', description: 'Come and see', jpegThumbnail: 'jpeg' })
  assert.deepEqual([b, c], [null, null])
  assert.equal((await srv.api('/api/test', { message: link, preview })).code, 200)
  assert.equal(fake.sent.at(-1).content.linkPreview.title, 'New stock')
})

// ---------- voice notes ----------

test('a voice note goes as a voice note, on its own', async () => {
  const srv = await bulkServer()
  const { body: media } = await upload(srv, Buffer.from('OggS'), 'audio/ogg; codecs=opus', 'Voice note.ogg')
  assert.equal(media.kind, 'voice')
  const waveform = Array.from({ length: 64 }, (_, i) => i)
  const body = { phones: [A], media: { id: media.id, seconds: 7.2, waveform }, agreed: true }
  assert.equal((await srv.api('/api/bulk/check', { ...body, message: 'Hi' })).code, 400, 'WhatsApp has no voice notes with text')
  assert.equal((await srv.api('/api/bulk/start', body)).code, 200)
  await srv.until('done', (st) => st.bulk?.status === 'done')
  const { content } = fake.sent[0]
  assert.deepEqual([content.ptt, content.mimetype, content.seconds, [...content.waveform]], [true, 'audio/ogg; codecs=opus', 7, waveform])
  assert.equal(await readFile(content.audio.url, 'utf8'), 'OggS')
})

// ---------- after WhatsApp says stop ----------

const DAY = 24 * 3600
const lock = (srv, hours, enforcementType) => (srv.sock || fake.sockets.at(-1)).ev.emit('connection.update', { reachoutTimeLock: { isActive: true, timeEnforcementEnds: new Date(Date.now() + hours * 3600 * 1000), enforcementType } })

test("WhatsApp's reason for a restriction is shown and kept, also after it ended and the app was closed", async () => {
  const srv = await bulkServer(AUTO)
  await srv.start(list([A, B, C]))
  await srv.until('the first', (st) => st.bulk.sent === 1)
  lock(srv, 24, 'BIZ_QUALITY')
  lock(srv, 24, 'BIZ_QUALITY') // it is told again at every login
  let s = await srv.until('the pause', (st) => st.bulk.status === 'paused')
  assert.match(s.bulk.error, /BIZ_QUALITY/)
  assert.deepEqual(s.notes.map((n) => /BIZ_QUALITY/.test(n.what)), [true], 'once')
  await pause(300)
  forward(DAY + 60)
  const again = await startServer({ copyFrom: srv.dir, env: AUTO })
  started.push(again)
  await reconnect(again)
  s = await again.state()
  assert.equal(s.lockUntil, null)
  assert.match(s.notes[0].what, /BIZ_QUALITY/)
})

test('after a restriction it starts again at 50 a day, 50 more after a good day, and new people wait a week', async () => {
  for (const env of [AUTO, FAST]) { // a limit he set himself is no way around it
    const srv = await bulkServer(env)
    wrote(srv, A)
    await pause(100)
    lock(srv, 24, 'DEFAULT')
    forward(DAY + 60)
    await srv.start(list([A, B]))
    let s = await srv.until('A', (st) => st.bulk.sent === 1)
    assert.equal(s.pace.perDay, 50)
    forward(43); await pause(1500)
    s = await srv.state()
    assert.equal(fake.sent.length, 1, 'B never wrote')
    assert.equal(s.pace.leftFresh, 0)
    assert.ok(s.bulk.resumesAt >= s.pace.slowUntil, 'the screen does not promise B a message tomorrow')
    forward(6 * DAY); await pause(1500)
    assert.equal(fake.sent.length, 1, 'not within the week')
    forward(DAY)
    await srv.until('B after the week', (st) => st.bulk.status === 'done')
  }

  const first = await bulkServer(AUTO)
  const slowUntil = Date.now() + 5 * DAY * 1000
  const good = { limit: 50, count: 50, delivered: 48, stops: 0, trouble: false, slowUntil }
  const next = await onDay(first, { ...good, since: YESTERDAY() }, [{ phone: A, text: 'x', status: 'sent', at: 1 }])
  const { pace } = await next.state()
  assert.deepEqual([pace.perDay, pace.slowUntil], [100, slowUntil])
  const row = { phone: B, text: 'x', status: 'waiting', jid: jid(B) }
  const same = await onDay(first, { ...good, since: Date.now() - 1000 }, [row], { known: [B], lastAt: 0 })
  forward(660); await pause(1500)
  assert.deepEqual([(await same.state()).pace.perDay, fake.sent.length], [50, 0], 'it does not double within the day')
})

test('at the first warning from WhatsApp it stops, once for each warning', async () => {
  const srv = await bulkServer(AUTO)
  wrote(srv, A, B)
  await srv.start(list([A, B, C]))
  await srv.until('the first', (st) => st.bulk.sent === 1)
  const warn = (capping_status) => srv.sock.ev.emit('message-capping.update', { capping_status })
  warn('NONE')
  assert.equal((await srv.state()).bulk.status, 'running')
  warn('FIRST_WARNING')
  let s = await srv.state()
  assert.equal(s.bulk.status, 'paused')
  assert.match(s.bulk.error, /FIRST_WARNING/)
  assert.match(s.notes.at(-1).what, /FIRST_WARNING/)
  assert.equal(s.pace.leftFresh, 0, 'new people wait')
  await srv.api('/api/bulk/resume', {})
  warn('FIRST_WARNING') // asked again at the next login
  forward(43)
  s = await srv.until('B, who wrote', (st) => st.bulk.sent === 2)
  assert.equal(s.bulk.status, 'running')
  warn('SECOND_WARNING')
  assert.equal((await srv.state()).bulk.status, 'paused')
})

test('when WhatsApp logs the app out it starts slowly after the next login; when he does it himself it does not', async () => {
  for (const [how, want] of [['his own', 250], ['by WhatsApp', 50], ['a ban', 50]]) {
    const srv = await bulkServer(AUTO)
    if (how === 'his own') await srv.api('/api/unlink', {})
    else srv.sock.close(how === 'a ban' ? 403 : 401, { message: 'Stream Errored', data: { attrs: { type: 'device_removed' } } })
    await srv.until('logged out', (st) => st.wa.connection === 'disconnected')
    await srv.api('/api/link', { phone: ME })
    fake.sockets.at(-1).open()
    const s = await srv.until('logged in', (st) => st.wa.connection === 'open')
    assert.equal(s.pace.perDay, want, how)
    assert.equal(s.notes.length, how === 'his own' ? 0 : 1)
  }
})

test('1,000 a day is for everyone together, and new people keep their small limit with a number he sets himself', async () => {
  const first = await bulkServer(AUTO)
  const rows = [A, B].map((phone) => ({ phone, text: 'x', status: 'waiting', jid: jid(phone) }))
  let srv = await onDay(first, { since: Date.now() - 1000, limit: 1000, freshLimit: 50, count: 999, fresh: 10, delivered: 950 }, rows, { known: [A], lastAt: 0 })
  await srv.until('the last one', (st) => st.bulk.sent === 1)
  forward(43); await pause(1500)
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(A)])

  srv = await bulkServer({ BULK_GAP_SECONDS: '0', BULK_PER_DAY: '1000' })
  const { pace } = await srv.state()
  assert.deepEqual([pace.leftToday, pace.leftFresh], [1000, 20])
})

test('a new random wait for each person, 30 to 42 seconds: about 100 an hour, also with a shorter one chosen in an earlier version', async (t) => {
  const first = await bulkServer(AUTO)
  const rows = many(3).map((phone) => ({ phone, text: 'x', status: 'waiting', jid: jid(phone) }))
  const random = t.mock.method(Math, 'random')
  for (const pace of [undefined, { auto: false, gap: 10, perDay: 1000 }]) {
    random.mock.mockImplementation(() => 0)
    const srv = await onDay(first, { since: Date.now() - 1000 }, rows, { known: many(3), lastAt: 0, pace })
    await srv.until('the first', (st) => st.bulk.sent === 1)
    random.mock.mockImplementation(() => 0.999)
    forward(26); await pause(1500)
    assert.equal(fake.sent.length, 1, 'the shortest wait is 30 seconds')
    forward(3)
    await srv.until('the second', (st) => st.bulk.sent === 2)
    forward(38); await pause(1500)
    assert.equal(fake.sent.length, 2, 'the next wait is another one: 42 seconds')
    forward(3)
    const s = await srv.until('the third', (st) => st.bulk.sent === 3)
    assert.equal(s.pace.gap, 36, 'the middle')
    assert.ok(s.pace.gaps.every((gap) => 3600 / gap <= 100), 'nothing faster can be chosen')
    assert.equal((await srv.api('/api/pace', { gap: 30 })).code, 400)
    await srv.api('/api/bulk/stop', {})
  }
})

// ---------- people who already got a message ----------

test('who already got the same message is left out of the next sends, unless he wants it; another message still goes', async () => {
  const srv = await bulkServer()
  fake.notOnWhatsApp = [C]
  const check = async (s, phones, more) => { const { body } = await s.api('/api/bulk/check', { phones, message: 'x', skipSent: true, ...more }); return [body.total, body.sentBefore] }
  const all = [A, B, C, ...many(1)]
  assert.deepEqual(await check(srv, all), [4, 0])
  await srv.start(list([A, C]))
  await srv.until('done', (st) => st.bulk?.status === 'done')
  assert.deepEqual(await check(srv, all), [3, 1], 'C did not get it')
  assert.deepEqual(await check(srv, all, { message: 'something new' }), [4, 0])
  const res = await srv.api('/api/bulk/start', { phones: [A, B], message: 'x', skipSent: true, agreed: true })
  assert.equal(res.body.bulk.total, 1)
  await srv.until('done', (st) => st.bulk.status === 'done')
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(A), jid(B)])
  assert.deepEqual(await check(srv, all), [2, 2], 'also from the send before the last')
  assert.deepEqual(await check(srv, all, { skipSent: false }), [4, 2])
  srv.sock.ev.emit('messages.update', [{ key: { id: 'MSG' + fake.msgCount }, update: { status: 0, messageStubParameters: ['479'] } }])
  assert.deepEqual(await check(srv, all), [3, 1], 'WhatsApp refused it afterwards, so B did not get it')
  await pause(300)
  const again = await startServer({ copyFrom: srv.dir, env: FAST })
  started.push(again)
  assert.deepEqual(await check(again, all), [3, 1], 'after the app was closed')
})

test('the same photo added again is known as the same one, also with other words under it', async () => {
  const srv = await bulkServer()
  const photo = async (bytes) => ({ id: (await upload(srv, Buffer.from(bytes), 'image/jpeg', 'p.jpg')).body.id })
  const send = async (phones, bytes, message) => {
    const res = await srv.api('/api/bulk/start', { phones, message, media: await photo(bytes), skipSent: true, agreed: true })
    if (res.code === 200) await srv.until('done', (st) => st.bulk.status === 'done')
    return res.code
  }
  await send([A], 'eid photo', 'Eid sale')
  await send([B], 'another photo', 'Eid sale')
  fake.sent = []
  await send([A, B, C], 'eid photo', 'Last day!')
  assert.deepEqual(fake.sent.map((m) => m.jid), [jid(B), jid(C)])
  assert.equal(await send([A, B, C], 'eid photo', ''), 400, 'nobody is left')
})

test('the update from an earlier version knows who got the last send, and starts slowly', async () => {
  const first = await bulkServer(AUTO)
  const { body: media } = await upload(first, Buffer.from('eid photo'), 'image/jpeg', 'p.jpg')
  await first.api('/api/bulk/start', { phones: [A], media: { id: media.id }, agreed: true })
  await first.until('done', (st) => st.bulk?.status === 'done')
  await pause(300)
  const file = join(first.dir, 'data', 'bulk.json')
  const { notes, ...old } = JSON.parse(await readFile(file, 'utf8'))
  delete old.bulk.media.hash
  Object.assign(old.day, { limit: 2500, since: YESTERDAY(), count: 600, delivered: 580 })
  old.bulk.rows.push({ phone: B, text: '', status: 'sending' }, { phone: C, text: '', status: 'waiting' })
  old.bulk.status = 'paused'
  await writeFile(file, JSON.stringify(old))
  const srv = await startServer({ copyFrom: first.dir, env: AUTO })
  started.push(srv)
  const { body: same } = await upload(srv, Buffer.from('eid photo'), 'image/jpeg', 'p.jpg')
  const { body } = await srv.api('/api/bulk/check', { phones: [A, B, C], media: { id: same.id }, skipSent: true })
  assert.deepEqual([body.total, body.sentBefore], [1, 2], 'B may have got it, so not twice')
  assert.equal((await srv.state()).pace.perDay, 50)
})
