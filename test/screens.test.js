// Screen tests: a real Chrome, set up like an Android phone, taps through the app by the words on screen.
// Needs Google Chrome or Microsoft Edge installed. Run: npm test

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, devices } from 'playwright-core'
import { createServer } from 'node:http'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fake, ME, jid, pause, waitFor, startServer, linkedServer } from './helpers.js'

let browser
before(async () => {
  for (const channel of ['chrome', 'msedge']) {
    try { browser = await chromium.launch({ channel, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }); break } catch { /* try the next browser */ }
  }
  assert.ok(browser, 'The screen tests need Google Chrome or Microsoft Edge installed')
})
after(() => browser?.close())

// inApp: with what the Android app adds, so its own screens and buttons are tested too
async function phone (srv, query = '?key=testkey', { inApp = false } = {}) {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], locale: 'en-US' })
  if (inApp) {
    await ctx.addInitScript(() => {
      window.calls = []
      window.Android = { loadContacts: () => window.calls.push('contacts'), copy: (t) => window.calls.push('copy ' + t), openWhatsApp: () => window.calls.push('whatsapp'), postStatus: (...a) => { window.calls.push(['status', ...a]); return !window.noWhatsApp } }
    })
  }
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (r) => { if (!/^(http:\/\/127\.0\.0\.1|blob:|data:)/.test(r.url())) errors.push('asked the internet for ' + r.url()) })
  await page.goto(`http://127.0.0.1:${srv.port}/${query}`)
  page.done = async () => { assert.deepEqual(errors, [], 'no script errors'); await ctx.close() }
  return page
}
const see = (page, text) => page.getByText(text).first().waitFor({ timeout: 6000 })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const link = (page, name) => page.getByRole('link', { name, exact: true })
const shot = (page, name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png` })
const FAST = { BULK_GAP_SECONDS: '0', BULK_PER_DAY: '200' }
const SLOW = { BULK_GAP_SECONDS: '600', BULK_PER_DAY: '200' }
const PEOPLE = [{ id: jid('923005550001'), name: 'Ali <b>Khan</b>' }, { id: jid('923005550002'), name: 'Sara' }, { id: jid('923005550003'), name: 'علی رضا' }]
// Real files, made by the browser itself
const picture = (page) => page.evaluate(() => { const c = document.createElement('canvas'); c.width = 2400; c.height = 1200; const x = c.getContext('2d'); x.fillStyle = '#2B2118'; x.fillRect(0, 0, 2400, 1200); x.fillStyle = '#F4EADB'; x.font = '200px sans-serif'; x.fillText('New stock is in', 300, 650); return c.toDataURL('image/png').split(',')[1] }).then((b) => Buffer.from(b, 'base64'))

test('log in: a refused connection is explained, then a code, or a QR, and Home opens', async () => {
  const srv = await startServer()
  const page = await phone(srv)
  await see(page, 'Any account works')
  await shot(page, '1-login')
  await page.getByLabel('WhatsApp number').fill('0300 0000009')
  const connect = async (name) => {
    const count = fake.sockets.length
    await button(page, name).click()
    await waitFor('the connection', () => fake.sockets.length > count)
    return fake.sockets.at(-1)
  }
  ;(await connect('Get code')).close(405)
  await see(page, 'refused the connection (405)')
  ;(await connect('Get code')).qr()
  await page.getByRole('img', { name: 'Code A B C D 1 2 3 4' }).waitFor()
  await shot(page, '2-code')
  ;(await connect('Show a QR code instead')).qr()
  await page.getByAltText('QR code to log in').waitFor()
  await button(page, 'Use a number instead').click()
  ;(await connect('Get code')).open()
  await see(page, 'WhatsApp linked')
  await see(page, 'Load your contacts')
  await page.done()
})

test('a photo with a message and a link: choose people, review, test, agree, send, results', async () => {
  const srv = await linkedServer({ env: FAST, contacts: PEOPLE })
  fake.notOnWhatsApp = ['923005550002']
  const page = await phone(srv)
  await see(page, 'Send your first message')
  await shot(page, '3-home-empty')
  await link(page, 'New message').click()
  await button(page, 'Review before sending').click()
  await see(page, 'Write a message, or add')
  await page.setInputFiles('#visual', { name: 'stock.png', mimeType: 'image/png', buffer: await picture(page) })
  await page.getByAltText('Your photo').waitFor()
  await page.getByLabel('Message').fill('New stock is in')
  await page.getByLabel(/^Link/).fill('yourshop.pk/new')
  await button(page, 'Review before sending').click()
  await see(page, 'Choose who gets it first')

  await page.getByRole('link', { name: /Nobody chosen yet/ }).click()
  await see(page, 'Ali <b>Khan</b>')
  await button(page, 'Select all').click()
  await see(page, '3 of 3 chosen')
  await page.getByLabel('Search name or number').fill('علی')
  assert.equal(await page.locator('#people label').count(), 1)
  await page.getByLabel(/علی رضا/).uncheck()
  await page.getByLabel('Search name or number').fill('')
  await see(page, '2 of 3 chosen')
  await shot(page, '4-pick')
  await link(page, 'Done').click()
  await see(page, '2 people chosen')
  assert.equal(await page.getByLabel('Message').inputValue(), 'New stock is in', 'what he wrote is still there')
  await shot(page, '5-new')

  await button(page, 'Review before sending').click()
  await see(page, 'Check before sending')
  await see(page, 'https://yourshop.pk/new')
  assert.ok(await button(page, 'Send to 2 people').isDisabled(), 'not before agreeing')
  await button(page, 'Send a test to my own number').click()
  await see(page, 'Look in the chat with yourself')
  assert.equal(fake.sent.length, 1)
  assert.equal(fake.sent[0].jid, jid(ME))
  await page.getByLabel('These people know me and agreed to get messages').check()
  await shot(page, '6-review')
  await button(page, 'Send to 2 people').click()
  await see(page, 'Results')
  await see(page, 'Not on WhatsApp')
  const { jid: to, content } = fake.sent[1]
  assert.equal(to, jid('923005550001'))
  assert.equal(content.caption, 'New stock is in\n\nhttps://yourshop.pk/new')
  assert.equal(content.mimetype, 'image/jpeg')
  assert.deepEqual([content.width, content.height], [1600, 800], 'made smaller, like WhatsApp does')
  assert.ok(content.jpegThumbnail.length > 100, 'with a small preview')
  await shot(page, '7-results')
  await link(page, 'Back').click()
  await see(page, 'Last send')
  await shot(page, '8-home')
  await link(page, 'Contacts').click()
  await button(page, 'Not sent 1').click()
  assert.equal(await page.locator('#people > div').count(), 1)
  await button(page, 'All 3').click()
  await shot(page, '9-contacts')
  await page.done()
})

test('a video gets its size, length and preview; any other file goes as a file; both can be removed', async () => {
  const srv = await linkedServer({ contacts: PEOPLE })
  const page = await phone(srv)
  await link(page, 'New message').click()
  // Chrome can record a short real video, as mp4 where it is able to
  const video = await page.evaluate(async () => {
    const type = 'video/mp4'
    if (!MediaRecorder.isTypeSupported(type)) return null
    const c = document.createElement('canvas'); c.width = 320; c.height = 180
    const x = c.getContext('2d'); const rec = new MediaRecorder(c.captureStream(25), { mimeType: type }); const parts = []
    rec.ondataavailable = (e) => parts.push(e.data)
    rec.start()
    for (let i = 0; i < 25; i++) { x.fillStyle = `hsl(${i * 14} 80% 50%)`; x.fillRect(0, 0, 320, 180); await new Promise((r) => setTimeout(r, 50)) }
    await new Promise((r) => { rec.onstop = r; rec.stop() })
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
    let s = ''; for (const b of bytes) s += String.fromCharCode(b)
    return btoa(s)
  })
  if (video) {
    await page.setInputFiles('#visual', { name: 'clip.mp4', mimeType: 'video/mp4', buffer: Buffer.from(video, 'base64') })
    await page.getByLabel('Your video').waitFor()
    await button(page, 'Everyone').click()
    await button(page, 'Review before sending').click()
    await button(page, 'Send a test to my own number').click()
    await waitFor('the test', () => fake.sent.length === 1)
    const { content } = fake.sent[0]
    assert.ok(content.video.url)
    assert.deepEqual([content.width, content.height, content.mimetype], [320, 180, 'video/mp4'])
    assert.ok(content.jpegThumbnail.length > 100)
    assert.equal(content.caption, undefined, 'a video needs no message')
    await link(page, 'Back').click()
    await button(page, 'Remove').click()
  }
  await page.setInputFiles('#document', { name: 'قیمتیں list.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') })
  await see(page, 'قیمتیں list.pdf')
  await button(page, 'Everyone').click()
  await button(page, 'Review before sending').click()
  await button(page, 'Send a test to my own number').click()
  await waitFor('the file', () => fake.sent.at(-1)?.content.document)
  assert.equal(fake.sent.at(-1).content.fileName, 'قیمتیں list.pdf')
  await page.done()
})

test('a CSV gives each person their own message, and its bad rows are shown', async () => {
  const srv = await linkedServer({ env: FAST })
  const page = await phone(srv, '?key=testkey#new')
  await button(page, 'CSV file').click()
  await page.setInputFiles('#csv', { name: 'list.csv', mimeType: 'text/csv', buffer: Buffer.from('number,message\n03005550001,Hi Ali\nabc,x\n') })
  await see(page, 'list.csv')
  await button(page, 'Review before sending').click()
  await see(page, 'Row 3: abc')
  await page.getByLabel('These people know me and agreed to get messages').check()
  await button(page, 'Send to 1 person').click()
  await see(page, 'Results')
  assert.equal(fake.sent[0].content.text, 'Hi Ali')
  await page.done()
})

test('the test to his own number is what people get: a link is in it once, also without a message or from a CSV', async () => {
  const srv = await linkedServer({ env: FAST, contacts: PEOPLE })
  const page = await phone(srv, '?key=testkey#new')
  const tested = async () => {
    fake.sent = []
    await button(page, 'Review before sending').click()
    await button(page, 'Send a test to my own number').click()
    await waitFor('the test', () => fake.sent.length)
    return fake.sent[0].content.text
  }
  await page.getByLabel(/^Link/).fill('http://127.0.0.1:1/shop')
  await button(page, 'Everyone').click()
  assert.equal(await tested(), 'http://127.0.0.1:1/shop')

  await link(page, 'Back').click()
  await button(page, 'CSV file').click()
  await page.setInputFiles('#csv', { name: 'list.csv', mimeType: 'text/csv', buffer: Buffer.from('923005550001,Hello Ali') })
  assert.equal(await tested(), 'Hello Ali\n\nhttp://127.0.0.1:1/shop')
  await page.done()
})

test('typing is not interrupted when contacts arrive, and a contacts file can be imported', async () => {
  const srv = await linkedServer()
  const page = await phone(srv, '?key=testkey#new')
  const box = page.getByLabel('Message')
  await box.pressSequentially('Hel')
  srv.sock.ev.emit('contacts.upsert', PEOPLE)
  await button(page, 'Everyone').waitFor()
  await pause(2500)
  await page.keyboard.type('lo')
  assert.equal(await box.inputValue(), 'Hello')
  await page.goto(`http://127.0.0.1:${srv.port}/#import`)
  await page.setInputFiles('#vcf', { name: 'contacts.vcf', mimeType: 'text/vcard', buffer: Buffer.from('BEGIN:VCARD\nFN:Zain\nTEL:03005550009\nEND:VCARD\n') })
  await see(page, '1 number added')
  await link(page, 'Back').click()
  await see(page, 'Zain')
  await page.done()
})

test('while sending: progress, pause, resume, stop with two taps; settings; log out with two taps', async () => {
  const srv = await linkedServer({ env: SLOW, contacts: PEOPLE })
  await srv.api('/api/bulk/start', { phones: PEOPLE.map((p) => p.id.split('@')[0]), message: 'Eid sale', agreed: true })
  const page = await phone(srv, '?key=testkey#new')
  await see(page, 'of 3')
  await see(page, 'Next')
  await shot(page, '10-sending')
  await button(page, 'Pause').click()
  await page.getByRole('heading', { name: 'Paused' }).waitFor()
  await button(page, 'Resume').click()
  await page.getByRole('heading', { name: 'Sending' }).waitFor()
  await button(page, 'Stop').click()
  await button(page, 'Tap again to stop for good').click()
  await see(page, 'Never tried')

  await link(page, 'Back').click()
  await link(page, 'Settings').click()
  await button(page, 'Automatic').click()
  await see(page, 'Today: up to 250 people who wrote to you before, and 20 who never did')
  await see(page, 'One every 30 to 42 seconds, so about 100 an hour')
  await shot(page, '12-automatic')
  await button(page, 'Set it myself').click()
  await button(page, '2 min').click()
  await page.locator('[data-value="120"][aria-pressed="true"]').waitFor()
  await see(page, 'now 100 to 140 seconds')
  assert.equal((await srv.state()).pace.gap, 120)
  await shot(page, '11-settings')
  await button(page, 'Log out, or switch account').click()
  await button(page, 'Tap again to log out').click()
  await see(page, 'Log in to WhatsApp')
  await page.done()
})

test('in the Android app: contacts are asked for, the code is copied and WhatsApp opens, Back goes up one screen', async () => {
  const srv = await startServer()
  const page = await phone(srv, '?key=testkey', { inApp: true })
  await page.getByLabel('WhatsApp number').fill(ME)
  const count = fake.sockets.length
  await button(page, 'Get code').click()
  await waitFor('the connection', () => fake.sockets.length > count)
  fake.sockets.at(-1).qr()
  await button(page, 'Copy code and open WhatsApp').click()
  fake.sockets.at(-1).open()
  await see(page, 'WhatsApp linked')
  await waitFor('contacts to be asked for', async () => (await page.evaluate(() => window.calls)).includes('contacts'))
  assert.deepEqual(await page.evaluate(() => window.calls), ['copy ABCD1234', 'whatsapp', 'contacts'])
  await page.evaluate(() => window.onPhoneContacts([{ name: 'Ali', phone: '03005550001' }]))
  await see(page, '1 contact')
  assert.equal(await page.evaluate(() => window.appBack()), false, 'from Home, Back leaves the app')
  await link(page, 'New message').click()
  await page.getByRole('link', { name: /Nobody chosen yet/ }).click()
  await see(page, 'Choose people')
  assert.equal(await page.evaluate(() => window.appBack()), true)
  await page.getByRole('heading', { name: 'New message' }).waitFor()
  await page.done()
})

test('the key: missing or wrong is explained and tried once; the right one leaves the address bar and is remembered', async () => {
  const srv = await linkedServer()
  const none = await phone(srv, '')
  await see(none, 'ends with ?key=')
  await none.done()
  const wrong = await phone(srv, '')
  let asked = 0
  wrong.on('request', (r) => { if (r.url().includes('/api/state')) asked++ })
  await wrong.goto(`http://127.0.0.1:${srv.port}/?key=wrong`)
  await see(wrong, "Can't reach the program")
  await pause(3000)
  assert.ok(asked <= 1)
  await wrong.done()
  const page = await phone(srv)
  await see(page, 'WhatsApp linked')
  assert.ok(!page.url().includes('key='))
  await page.reload()
  await see(page, 'WhatsApp linked')
  await page.done()
})

// ---------- icons ----------

test('on a small phone every button has its icon, and every icon can be seen, on every screen', async () => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true })
  await ctx.addInitScript(() => { window.Android = { loadContacts () {}, copy () {}, openWhatsApp () {}, postStatus () {} } })
  const page = await ctx.newPage()
  const open = async (srv, screen = '') => { await page.goto('about:blank'); await page.goto(`http://127.0.0.1:${srv.port}/?key=testkey#${screen}`); await page.locator('h1').first().waitFor(); await pause(400) }
  const problems = []
  const look = async (screen) => {
    problems.push(...await page.evaluate((screen) => {
      const found = []
      const say = (e, what) => found.push(`${screen}: "${e.textContent.trim().slice(0, 40)}" ${what}`)
      for (const e of document.querySelectorAll('.btn, .btn-2, .btn-danger, .task, .pickrow')) if (!e.querySelector('svg')) say(e, 'has no icon')
      for (const e of document.querySelectorAll('svg')) {
        e.scrollIntoView({ block: 'center' })
        const r = e.getBoundingClientRect()
        const box = e.closest('.btn, .btn-2, .btn-danger, .card, .pickrow')
        const edge = box?.getBoundingClientRect()
        if (r.width < 16 || r.height < 16 || r.left < 0 || r.right > innerWidth) say(box || e.parentElement, 'has an icon that is cut off')
        if (!e.getBBox().width || getComputedStyle(e).stroke === 'none') say(box || e.parentElement, 'has an empty icon')
        if (edge && edge.width > 60 && box.matches('.btn, .btn-2, .card, .pickrow') && (r.left - edge.left < 7 || edge.right - r.right < 7)) say(box, 'has an icon against its edge')
      }
      return found
    }, screen))
  }

  let srv = await startServer()
  await open(srv); await look('login')
  await srv.api('/api/link', { phone: ME }); fake.sockets.at(-1).close(405); await see(page, 'refused'); await look('login error')
  await srv.api('/api/link', { phone: ME }); fake.sockets.at(-1).qr(); await see(page, 'Link with a code'); await look('code')
  await srv.api('/api/link', { qr: true }); fake.sockets.at(-1).qr(); await see(page, 'Scan to log in'); await look('qr')
  srv = await linkedServer(); await open(srv); await look('home, no contacts')
  srv = await linkedServer({ env: FAST, contacts: PEOPLE }); fake.send = async (to) => { if (to === PEOPLE[0].id) throw new Error('boom') }
  await open(srv); await look('home')
  await open(srv, 'new'); await look('new')
  await button(page, 'CSV file').click(); await look('new, csv')
  await page.setInputFiles('#document', { name: 'list.pdf', mimeType: 'application/pdf', buffer: Buffer.from('x') }); await see(page, 'list.pdf'); await look('new, file')
  await button(page, 'Everyone').click(); await button(page, 'Review before sending').click(); await see(page, 'Check before sending'); await look('review')
  const all = { phones: PEOPLE.map((p) => p.id.split('@')[0]), message: 'x', agreed: true }
  await srv.api('/api/bulk/start', all); await srv.until('done', (s) => s.bulk?.status === 'done')
  for (const screen of ['results', 'contacts', 'pick', 'import', 'settings', 'home']) { await open(srv, screen); await look(screen + ' after a send') }
  srv = await linkedServer({ env: SLOW, contacts: PEOPLE }); await srv.api('/api/bulk/start', all)
  await open(srv, 'sending'); await look('sending'); await open(srv); await look('home, sending')
  await srv.api('/api/bulk/pause', {}); await open(srv, 'sending'); await look('paused')
  await ctx.close()
  assert.deepEqual([...new Set(problems)], [])
})

// ---------- voice notes ----------

test('a voice note is recorded, played back, and arrives as a real Ogg Opus file with its length and waveform', async () => {
  const srv = await linkedServer({ env: FAST, contacts: PEOPLE })
  const page = await phone(srv, '?key=testkey#new')
  await page.getByLabel('Message').fill('Not with a voice note')
  await button(page, 'Voice note').click()
  await see(page, 'Recording')
  await button(page, 'Cancel').click()
  await button(page, 'Voice note').click()
  await see(page, '0:02')
  await shot(page, '13-recording')
  assert.ok(await button(page, 'Review before sending').isDisabled())
  await button(page, 'Stop').click()
  await page.getByLabel('Your voice note').waitFor()
  assert.equal(await page.getByLabel('Message').count(), 0, 'WhatsApp has no voice notes with text')
  await see(page, 'goes on its own')
  await shot(page, '14-voice')
  await button(page, 'Everyone').click()
  await button(page, 'Review before sending').click()
  await button(page, 'Send a test to my own number').click()
  await waitFor('the voice note', () => fake.sent.length === 1)
  const { content } = fake.sent[0]
  assert.equal(content.ptt, true)
  assert.ok(content.seconds >= 2 && content.seconds <= 4, 'length ' + content.seconds)
  assert.equal(content.waveform.length, 64)
  assert.ok(Math.max(...content.waveform) > 50, 'the fake microphone beeps')
  const bytes = await readFile(content.audio.url)
  assert.equal(bytes.toString('latin1', 0, 4), 'OggS')
  assert.equal(bytes.toString('latin1', 28, 36), 'OpusHead')
  const played = await page.evaluate(async (b64) => (await new AudioContext().decodeAudioData(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer)).duration, bytes.toString('base64'))
  assert.ok(Math.abs(played - content.seconds) < 1, 'a player reads all of it: ' + played)

  await link(page, 'Back').click()
  await button(page, 'Remove').click()
  assert.equal(await page.getByLabel('Message').inputValue(), 'Not with a voice note', 'the text comes back')
  // One that was saved from WhatsApp goes as a voice note too, any other sound as a file
  await page.setInputFiles('#document', { name: 'PTT-1.opus', mimeType: '', buffer: bytes })
  await page.getByLabel('Your voice note').waitFor()
  await button(page, 'Remove').click()
  await page.setInputFiles('#document', { name: 'song.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('ID3') })
  await see(page, 'Sent as a file')
  await page.done()
})

test('without a microphone it says so', async () => {
  const srv = await linkedServer({ contacts: PEOPLE })
  const page = await phone(srv, '?key=testkey#new')
  await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError') } })
  await button(page, 'Voice note').click()
  await see(page, /Allow the microphone/)
  await button(page, 'Voice note').waitFor()
  await page.done()
})

// ---------- link previews ----------

test('a link in the message shows its card before sending, and people get that card', async () => {
  const srv = await linkedServer({ env: FAST, contacts: PEOPLE })
  const page = await phone(srv, '?key=testkey#new')
  const pic = await picture(page)
  const web = createServer((req, res) => {
    if (req.url === '/pic.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(pic) }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url === '/shop' ? '<meta property="og:title" content="New &lt;stock&gt;"><meta property="og:description" content="Come and see"><meta property="og:image" content="/pic.png">' : 'x')
  })
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + web.address().port
  await page.getByLabel('Message').fill('Look at ' + url + '/shop')
  await button(page, 'Everyone').click()
  await button(page, 'Review before sending').click()
  await see(page, 'New <stock>')
  await see(page, 'Come and see')
  await shot(page, '15-link')
  await page.getByLabel('These people know me and agreed to get messages').check()
  await button(page, 'Send to 3 people').click()
  await see(page, 'Results')
  const { linkPreview } = fake.sent[0].content
  assert.equal(linkPreview.title, 'New <stock>')
  assert.equal(linkPreview.jpegThumbnail.toString('latin1', 0, 2), '\xff\xd8', 'a small JPEG, whatever the page had')

  await link(page, 'New message').click()
  await page.getByLabel('Message').fill('Look at ' + url + '/none')
  await button(page, 'Everyone').click()
  await button(page, 'Review before sending').click()
  await see(page, 'has no preview')
  web.close()
  await page.done()
})

// ---------- Status ----------

test('in the Android app the message can go to his Status too: WhatsApp opens with it, and nothing is sent by the app', async () => {
  const srv = await linkedServer({ env: FAST, contacts: PEOPLE })
  const page = await phone(srv, '?key=testkey#new', { inApp: true })
  const status = () => page.evaluate(() => window.calls.filter((c) => c[0] === 'status'))
  const review = async () => { await button(page, 'Review before sending').click(); await see(page, 'Check before sending') }
  await page.getByLabel('Message').fill('New stock is in')
  await page.getByLabel(/^Link/).fill('yourshop.invalid/new')
  await button(page, 'Everyone').click()
  await review()
  await see(page, 'Choose My status there')
  await button(page, 'Post to my Status too').click()
  assert.deepEqual(await status(), [['status', 'New stock is in\n\nhttps://yourshop.invalid/new', '', '']])
  assert.equal(fake.sent.length, 0)
  await shot(page, '19-status')

  await link(page, 'Back').click()
  await page.setInputFiles('#visual', { name: 'stock.png', mimeType: 'image/png', buffer: await picture(page) })
  await page.getByAltText('Your photo').waitFor()
  await review()
  await button(page, 'Post to my Status too').click()
  const [, text, id, type] = (await status())[1]
  assert.deepEqual([text, type], ['New stock is in\n\nhttps://yourshop.invalid/new', 'image/jpeg'])
  assert.match(id, /^[0-9a-f]{16}$/)
  await page.evaluate(() => { window.noWhatsApp = true })
  await button(page, 'Post to my Status too').click()
  await see(page, 'WhatsApp is not on this phone')

  // A Status has no files, and one person's own message is not for everybody
  await link(page, 'Back').click()
  await button(page, 'Remove').click()
  await page.setInputFiles('#document', { name: 'list.pdf', mimeType: 'application/pdf', buffer: Buffer.from('x') })
  await see(page, 'list.pdf')
  await review()
  assert.equal(await button(page, 'Post to my Status too').count(), 0)
  await link(page, 'Back').click()
  await button(page, 'Remove').click()
  await page.getByLabel(/^Link/).fill('')
  await button(page, 'CSV file').click()
  await page.setInputFiles('#csv', { name: 'list.csv', mimeType: 'text/csv', buffer: Buffer.from('03005550001,Ali you owe 500') })
  await see(page, 'list.csv')
  await review()
  await button(page, 'Post to my Status too').click()
  assert.equal((await status()).at(-1)[1], 'New stock is in')
  await page.done()

  const laptop = await phone(srv, '?key=testkey#new')
  await laptop.getByLabel('Message').fill('x')
  await button(laptop, 'Everyone').click()
  await button(laptop, 'Review before sending').click()
  await see(laptop, 'Check before sending')
  assert.equal(await button(laptop, 'Post to my Status too').count(), 0, 'only where WhatsApp is on the same phone')
  await laptop.done()
})

// ---------- today's limit ----------

test("when today's limit is reached the screen says it stopped and when it carries on; numbers not on WhatsApp are counted", async () => {
  const srv = await linkedServer({ env: { BULK_GAP_SECONDS: '0', BULK_PER_DAY: '1' }, contacts: PEOPLE })
  fake.notOnWhatsApp = ['923005550003']
  let go
  fake.check = () => new Promise((resolve) => { go = resolve })
  await srv.api('/api/bulk/start', { phones: PEOPLE.map((p) => p.id.split('@')[0]), message: 'Eid sale', agreed: true })
  const page = await phone(srv, '?key=testkey#sending')
  await page.getByRole('heading', { name: 'Checking numbers' }).waitFor()
  await see(page, '3 numbers to check')
  await waitFor('the check', () => go)
  go()
  await page.getByRole('heading', { name: 'Done for today' }).waitFor()
  await see(page, /carries on by itself .*(day).*\d:\d\d/)
  await see(page, '1 number is not on WhatsApp')
  await shot(page, '16-today')
  await link(page, 'Hide').click()
  await see(page, 'Done for today')
  await srv.api('/api/bulk/stop', {})
  await page.done()
})

test('5,000 people who wrote take about 5 days; while it waits for results the screen says what for', async () => {
  const srv = await linkedServer({ env: { BULK_GAP_SECONDS: '', BULK_PER_DAY: '' }, contacts: PEOPLE })
  const page = await phone(srv, '?key=testkey')
  await see(page, 'WhatsApp linked')
  const state = await srv.state()
  const show = async (bulk) => {
    await page.route('**/api/state', (r) => r.fulfill({ json: { ...state, bulk: { id: 'x', createdAt: Date.now(), status: 'running', error: null, text: 'Eid', total: 5000, sent: 0, read: 0, delivered: 0, failed: 0, invalid: 0, checking: 0, recent: [], problems: [], leftFresh: 0, left: 5000, leftToday: 1, resumesAt: null, proof: null, ...bulk } } }))
    await page.goto(`http://127.0.0.1:${srv.port}/#sending`)
  }
  await show({})
  await see(page, 'about 5 days if it goes well left')
  await page.unroute('**/api/state')
  await show({ sent: 300, left: 4700, leftToday: 0, night: true, resumesAt: new Date(2027, 0, 1, 9).getTime() })
  await page.getByRole('heading', { name: 'Stopped for the night' }).waitFor()
  await see(page, 'carries on by itself Friday')
  await shot(page, '18-night')
  await page.unroute('**/api/state')
  await show({ sent: 100, delivered: 70, left: 4900, resumesAt: Date.now() + 8e7, proof: { arrived: 70, needed: 80 } })
  await page.getByRole('heading', { name: 'Waiting for results' }).waitFor()
  await see(page, '70 of 80')
  await shot(page, '17-results')
  await page.done()
})

// ---------- people who already got a message ----------

test('the review leaves out who already got this message, and one tap brings them back', async () => {
  const srv = await linkedServer({ env: FAST, contacts: PEOPLE })
  await srv.api('/api/bulk/start', { phones: ['923005550001', '923005550002'], message: 'Eid sale', agreed: true })
  await srv.until('done', (s) => s.bulk?.status === 'done')
  const page = await phone(srv, '?key=testkey#new')
  await page.getByLabel('Message').fill('Eid sale')
  await button(page, 'Everyone').click()
  await button(page, 'Review before sending').click()
  await button(page, 'Send to 1 person').waitFor()
  await see(page, '2, left out')
  await shot(page, '20-sent-before')
  await page.getByLabel('Send it again to the 2 people who already got it').check()
  await button(page, 'Send to 3 people').waitFor()
  await page.getByLabel('Send it again to the 2 people who already got it').uncheck()
  await button(page, 'Send to 1 person').waitFor()
  await page.getByLabel('These people know me and agreed to get messages').check()
  await button(page, 'Send to 1 person').click()
  await see(page, 'Results')
  assert.deepEqual(fake.sent.map((m) => m.jid), ['923005550001', '923005550002', '923005550003'].map(jid))
  await page.done()
})

test('after a restriction the screens say why, how slowly it goes, and when new people are next', async () => {
  const srv = await linkedServer({ env: { BULK_GAP_SECONDS: '', BULK_PER_DAY: '' }, contacts: PEOPLE })
  srv.sock.ev.emit('connection.update', { reachoutTimeLock: { isActive: true, timeEnforcementEnds: new Date(Date.now() + 3600 * 1000), enforcementType: 'WEB_COMPANION_ONLY' } })
  const page = await phone(srv, '?key=testkey#settings')
  await see(page, 'Starting slowly')
  await see(page, 'WEB_COMPANION_ONLY')
  await shot(page, '21-slow')
  await page.goto(`http://127.0.0.1:${srv.port}/#new`)
  await page.getByLabel('Message').fill('Eid sale')
  await button(page, 'Everyone').click()
  await button(page, 'Review before sending').click()
  await see(page, /3, not before/)
  await page.done()
})

// ---------- other phones ----------

test('on small, short and large-letter phones nothing is cut off, and nothing covers what he types in', async () => {
  const problems = []
  const long = [...PEOPLE, { id: jid('923005550004'), name: 'MuhammadAbdulRahmanSiddiquiWholesaleTraders Rawalpindi' }]
  const [login, home, busy] = [await startServer(), await linkedServer({ contacts: long }), await linkedServer({ env: SLOW, contacts: long })]
  await busy.api('/api/bulk/start', { phones: long.map((p) => p.id.split('@')[0]), message: 'Eid sale starts tomorrow morning at nine https://yourshop.pk/a-very-long-address-without-spaces', agreed: true })
  await busy.until('one sent', (s) => s.bulk.sent === 1)
  // 320 by 300: a small phone with the keyboard open. 1.3: Android's largest letters in Settings
  for (const [width, height, zoom] of [[320, 568, 1], [320, 300, 1], [360, 740, 1.3], [640, 320, 1], [800, 1200, 1]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true })
    const page = await ctx.newPage()
    for (const [srv, screen] of [[login, ''], [home, ''], [home, 'new'], [home, 'pick'], [home, 'contacts'], [home, 'import'], [home, 'settings'], [busy, ''], [busy, 'sending'], [busy, 'settings']]) {
      await page.goto('about:blank')
      await page.goto(`http://127.0.0.1:${srv.port}/?key=testkey#${screen}`)
      await page.locator('h1').first().waitFor()
      if (screen !== '' || srv !== login) await pause(150) // the contacts
      problems.push(...await page.evaluate(([where, zoom]) => {
        const found = []
        const say = (e, what) => found.push(`${where}: "${(e.textContent || e.id).trim().slice(0, 40)}" ${what}`)
        if (zoom > 1) for (const [e, size] of [...document.querySelectorAll('body *')].map((e) => [e, parseFloat(getComputedStyle(e).fontSize)])) e.style.fontSize = size * zoom + 'px'
        if (document.documentElement.scrollWidth > innerWidth) say(document.body, 'is wider than the screen')
        for (const e of document.querySelectorAll('button, a, label, b, span, p, h1, input, textarea')) {
          if (e.closest('.sr') || e.closest('[hidden]') || e.matches('.sr')) continue
          const r = e.getBoundingClientRect()
          if (r.width && (r.left < -1 || r.right > innerWidth + 1)) say(e, 'goes off the side')
          if (e.matches('button, .btn, .btn-2, .nav a') && e.scrollWidth > e.clientWidth + 1) say(e, 'does not fit its button')
        }
        for (const e of document.querySelectorAll('main input:not(.sr):not([type=checkbox]), main textarea')) {
          e.focus({ preventScroll: true })
          e.scrollIntoView({ block: 'nearest' })
          const r = e.getBoundingClientRect()
          const top = document.elementFromPoint(r.left + r.width / 2, Math.min(r.bottom - 6, innerHeight - 1))
          if (top !== e) say(e, 'is covered by "' + (top?.textContent || '').trim().slice(0, 30) + '"')
        }
        return found
      }, [`${width}x${height} x${zoom} ${srv === login ? 'login' : screen || 'home'}`, zoom]))
    }
    await ctx.close()
  }
  assert.deepEqual([...new Set(problems)], [])
})

// Set OLD_CHROME to a Chrome 74 program (what Android 10 came with) to see it run there too: DESIGN.md, section 8
test('the screens in the Android app are written so that phones with an old browser inside can read them', async () => {
  const { packScreens } = await import('../android/screens.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'screens-'))
  await packScreens(dir)
  const js = await readFile(join(dir, 'app.js'), 'utf8')
  assert.ok(!/\?\.[a-z[(]|\?\?|^import /im.test(js.replace(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '')), 'newer JavaScript is left')
  assert.ok(!/\.text\(\)/.test(js.replace(/new Response\([^)]*\)\.text\(\)/g, '')), 'File.text() came with Chrome 76')
  const css = await readFile(join(dir, 'styles.css'), 'utf8')
  assert.ok(!/:has\(|:is\(|\bmin\(|\bmax\(|inset:/.test(css), 'newer CSS is left')

  // Before Chrome 84, `gap` did nothing between things in a row. Without it they must still have room.
  const srv = await linkedServer({ contacts: PEOPLE })
  const page = await phone(srv, '?key=testkey#new')
  await see(page, 'New message')
  const rooms = () => page.evaluate(() => [...document.querySelectorAll('.stack, .btn, .btn-2, .field, .bar, .actions, .pickrow')].map((e) => {
    const [a, b] = [...e.children].filter((c) => !c.matches('.sr')).map((c) => c.getBoundingClientRect())
    return b ? Math.round(Math.max(b.top - a.bottom, b.left - a.right)) : null
  }))
  const before = await rooms()
  await page.addStyleTag({ content: '* { row-gap: 0 !important; column-gap: 0 !important }' })
  await page.evaluate(() => document.documentElement.classList.add('no-gap'))
  assert.ok(before.some((n) => n >= 8))
  for (const [i, n] of (await rooms()).entries()) if (before[i] >= 4) assert.ok(n >= before[i] - 1, `${i}: ${n} instead of ${before[i]}`)
  await page.done()
})
