// WhatsApp bulk sender
// Log in with any WhatsApp account (a code, or a QR). The contacts saved on that phone then load by themselves.
// Pick people, or load a CSV of numbers and messages, and it sends to them one by one, slowly, up to a daily limit.
// Anyone who replies STOP gets nothing more.

import { createServer } from 'node:http'
import { readFile, writeFile, mkdir, rm, rename, readdir, stat } from 'node:fs/promises'
import { existsSync, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers, jidNormalizedUser } from 'baileys'
import pino from 'pino'
import QRCode from 'qrcode'

const ROOT = dirname(fileURLToPath(import.meta.url))
const AUTH_DIR = join(ROOT, 'auth')
const DATA_DIR = join(ROOT, 'data')
const PUBLIC_DIR = join(ROOT, 'public')
const MEDIA_DIR = join(DATA_DIR, 'media')
const MAX_MEDIA_BYTES = 64 * 1024 * 1024
const PORT = Number(process.env.PORT || 3000)
// On a server: HOST=127.0.0.1 (only Caddy, on the same machine, can reach it), PUBLIC_URL=https://...
const HOST = process.env.HOST || '0.0.0.0'
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '')
const MINUTE = 60 * 1000
const envNumber = (name, fallback) => { const n = Number(process.env[name]); return process.env[name] && n >= 0 ? n : fallback }
// Between one person and the next, and the most in a day. Settings can change them, to one of these.
// auto: the daily limit follows how people take the messages (see nextLimit), and gap and perDay are not used.
const pace = { auto: !process.env.BULK_PER_DAY, gap: envNumber('BULK_GAP_SECONDS', 30), perDay: envNumber('BULK_PER_DAY', 100) }
const GAPS = [10, 30, 60, 120]
const PER_DAY = [50, 100, 200, 500, 1000]
// People who never wrote to the account have their own small limit: WhatsApp restricts numbers that start many new
// chats, and others report it after 15 to 50 a day. People who wrote before are not new chats.
const AUTO = { gap: 10, known: { first: 100, least: 50, most: 1000 }, fresh: { first: 20, least: 10, most: 50 } }
const BULK_MAX_ROWS = 10000
const BULK_FAILS_IN_A_ROW = 3 // then something is wrong, so it pauses instead of failing for everyone
const logger = pino({ level: 'silent' })

// ---------- state ----------

// phone: the number last typed in for linking, kept so the form and "Get a new code" still have it
const blankWa = () => ({ connection: 'disconnected', me: null, meLid: null, phone: null, pairingCode: null, qr: null, linking: null, finishing: false, error: null })
let wa = blankWa()
let sock = null
let starting = false
let linkSince = 0 // when this login was started
let linkFails = 0 // connections lost in a row before a code or QR could be shown
let loginId = 0 // goes up with each new login, so nothing left over from the last one is saved into it
let credsSaved = Promise.resolve()
let accessKey = ''
let contacts = new Map() // phone -> { name, file or device: came from a contacts file or the phone itself, not from WhatsApp }
let contactsRev = Date.now() // goes up with every change, so the app knows when to load the list again
let bulk = null // the current or last bulk send: { id, createdAt, status, error, rows: [{ phone, text, status, error }] }
// Today, for the account `me`: messages sent (fresh: to new people), how many arrived, how many replied STOP, whether
// it had to stop, and the automatic limits
const newDay = (day, limit, freshLimit, me) => ({ day, limit, freshLimit, me, count: 0, fresh: 0, delivered: 0, stops: 0, trouble: false })
let bulkDay = newDay('', AUTO.known.first, AUTO.fresh.first, null)
let lockUntil = 0 // WhatsApp lets this account start no new chats until then
let quotaLeft = Infinity // messages to new people WhatsApp still allows, for accounts where it sets a number
let reconnectIn = 2000
let known = new Set() // numbers that have written to this account: they get a send first
let bulkLastAt = 0
let bulkFails = 0 // in a row
let paceChosen = false // set in Settings, so it is saved
let optOuts = new Set() // numbers that replied STOP

async function loadData() {
  await mkdir(MEDIA_DIR, { recursive: true })
  const keyFile = join(DATA_DIR, 'key.txt')
  if (existsSync(keyFile)) accessKey = (await readFile(keyFile, 'utf8')).trim()
  if (!accessKey) {
    accessKey = randomBytes(16).toString('hex') // 32 characters: far too many to guess, even without the lockout
    await writeFile(keyFile, accessKey)
  }
  await loadBulk()
  try {
    if (existsSync(CONTACTS_FILE)) contacts = new Map(JSON.parse(await readFile(CONTACTS_FILE, 'utf8')))
  } catch (e) { console.error('Could not read data/contacts.json:', e.message) }
}

// Saves one at a time, to a second file that then replaces the first, so a power cut can't leave half a file
function saver(file, content) {
  let last = Promise.resolve()
  return () => {
    last = last.catch(() => {}).then(async () => {
      await writeFile(file + '.tmp', JSON.stringify(content()))
      await rename(file + '.tmp', file)
    })
    last.catch(e => console.error('Could not save', file, e.message))
    return last
  }
}

// ---------- WhatsApp connection ----------

async function connect() {
  if (starting || sock) return
  starting = true
  try {
    await credsSaved // the last login is cleared away. And right after the code is accepted, the next connection needs what the last one learned
    await mkdir(AUTH_DIR, { recursive: true })
    const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
    const mine = loginId
    let codeSent = false
    // WhatsApp refuses (error 405) a version that is too old, so the current one is looked up each time.
    // If the lookup fails, this is the version that came with the library.
    const { version } = await Promise.race([fetchLatestBaileysVersion(), new Promise(r => setTimeout(r, 8000, {}))])
    const s = makeWASocket({
      auth,
      logger,
      ...(version && { version }),
      browser: Browsers.macOS('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      mediaCache: uploaded
    })
    sock = s
    if (wa.connection === 'disconnected') wa.connection = 'starting'

    s.ev.on('creds.update', () => {
      credsSaved = credsSaved.then(() => mine === loginId && saveCreds()).catch(e => console.error('login not saved', e?.message))
    })
    s.ev.on('messages.upsert', onIncoming)
    s.ev.on('messages.update', onStatus)
    s.ev.on('message-capping.update', setQuota)
    s.ev.on('contacts.upsert', addContacts)
    s.ev.on('contacts.update', addContacts)
    s.ev.on('messaging-history.set', onHistory) // the first login can bring them this way

    s.ev.on('connection.update', async (u) => {
      if (s !== sock) return
      const { connection, lastDisconnect, qr, reachoutTimeLock, passkeyRequired } = u
      if (passkeyRequired && wa.connection !== 'open') {
        return stopLinking('WhatsApp wants a passkey to link this account, and this app cannot give one. In WhatsApp, go to Settings, Account, Passkeys and remove it, then try again. Or use another account.')
      }
      if (reachoutTimeLock) setLock(reachoutTimeLock)

      if (qr && wa.linking === 'qr') {
        const picture = await QRCode.toDataURL(qr, { margin: 2, width: 560 })
        if (s !== sock || wa.linking !== 'qr') return // scanned meanwhile
        linkFails = 0
        wa.qr = picture // WhatsApp sends a fresh one every 20 seconds or so
        wa.connection = 'pairing'
      } else if (qr && wa.linking === 'code' && !codeSent && !auth.creds.registered) {
        // After a lost connection the same code is registered again, so the one he copied keeps working
        codeSent = true
        try {
          const code = await s.requestPairingCode(wa.phone, wa.pairingCode || undefined)
          if (s !== sock || wa.linking !== 'code') return
          wa.pairingCode = code
          wa.connection = 'pairing'
          linkFails = 0
        } catch (e) {
          if (s !== sock) return // the connection was lost meanwhile: the next one asks again
          console.error('pairing code failed', e?.message)
          // Stop here so the user can fix the number, instead of a button stuck on "Getting a code"
          return stopLinking('Could not get a code. Check the number, or use the QR code instead.')
        }
      }

      if (connection === 'open') {
        wa = { ...blankWa(), connection: 'open', phone: wa.phone, me: jidNormalizedUser(s.user?.id), meLid: s.user?.lid ? jidNormalizedUser(s.user.lid) : null }
        reconnectIn = 2000
        setAccount(wa.me)
        askLimits(s)
        console.log('Linked as', wa.me)
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode
        sock = null
        if (code === DisconnectReason.restartRequired) {
          // What WhatsApp sends right after the code or QR is accepted: connect again to finish
          Object.assign(wa, { linking: null, finishing: true, pairingCode: null, qr: null, connection: 'starting' })
          setTimeout(connect, 500)
        } else if (code === DisconnectReason.loggedOut) {
          console.log('WhatsApp logged this device out')
          pauseBulk('WhatsApp was logged out. Log in again, then tap Resume.')
          forgetWhatsAppContacts()
          await stopLinking(wa.linking || wa.finishing ? 'WhatsApp did not accept the login. Try again.' : 'WhatsApp logged the app out. Log in again to continue.')
        } else if (REFUSED[code]) {
          // Trying again and again would only make it worse. The login is kept, for when the ban is over.
          pauseBulk(REFUSED[code])
          wa = { ...blankWa(), phone: wa.phone, error: REFUSED[code] }
        } else if (wa.linking) {
          // Phones often drop the connection while he is in WhatsApp typing the code. So connect again and keep the
          // same code, until it is too old or WhatsApp can't be reached at all.
          const shown = wa.pairingCode || wa.qr
          if (Date.now() - linkSince > LINK_FOR) await stopLinking('The code ran out. Get a new one.')
          else if (code === 405 || (!shown && ++linkFails >= 5)) {
            await stopLinking(`WhatsApp refused the connection (${code || 'no answer'}). Check the internet and try again.`)
          } else setTimeout(connect, 1000)
        } else {
          wa.connection = wa.connection === 'open' ? 'reconnecting' : wa.connection
          setTimeout(connect, reconnectIn)
          reconnectIn = Math.min(reconnectIn * 2, MINUTE)
        }
      }
    })
  } catch (e) {
    wa = { ...blankWa(), phone: wa.phone, error: 'Could not start WhatsApp: ' + (e?.message || e) }
    console.error(e)
  } finally {
    starting = false
  }
}

const LINK_FOR = 10 * MINUTE // how long one code is kept working

// When the program starts: carry on with the saved login. If Android closed the app while he was typing the code,
// that code carries on too.
async function resume() {
  const file = join(AUTH_DIR, 'creds.json')
  if (!existsSync(file)) return
  try {
    const { me, pairingCode, account } = JSON.parse(await readFile(file, 'utf8'))
    if (!account) {
      linkSince = (await stat(file)).mtimeMs
      if (!pairingCode || !me?.id || Date.now() - linkSince > LINK_FOR) return stopLinking(null) // nothing to carry on with
      wa = { ...blankWa(), connection: 'pairing', linking: 'code', phone: userOf(me.id), pairingCode }
    }
  } catch (e) {
    console.error('Could not read the saved login:', e?.message)
    return stopLinking(null)
  }
  connect()
}

function closeSocket() {
  const s = sock
  sock = null
  if (s) { try { s.end(undefined) } catch { /* already closed */ } }
}

async function stopLinking(error) {
  loginId++
  closeSocket()
  wa = { ...blankWa(), phone: wa.phone, error }
  // In the same line as the saving, so this can never remove the files of the next login
  credsSaved = credsSaved.then(() => rm(AUTH_DIR, { recursive: true, force: true })).catch(e => console.error('login not removed', e?.message))
  await credsSaved
}

// how: 'code' (typed in on the phone with that number) or 'qr' (scanned by any phone)
async function startLinking(how, phone) {
  if (starting) throw httpError(409, 'Already connecting. Try again in a moment.')
  await stopLinking(null)
  linkSince = Date.now()
  linkFails = 0
  wa = { ...blankWa(), connection: 'starting', linking: how, phone }
  await connect()
}

async function unlink() {
  pauseBulk('WhatsApp was logged out. Log in again, then tap Resume.')
  const s = sock
  sock = null
  if (s) { try { await s.logout() } catch { try { s.end(undefined) } catch { /* ignore */ } } }
  forgetWhatsAppContacts()
  await stopLinking(null)
}

// Closes that need a person, not another try
const REFUSED = {
  402: 'WhatsApp has banned this number for a while. Open WhatsApp on the phone to see how long. Close this app until then.',
  403: 'WhatsApp has banned this number. Open WhatsApp on the phone and tap Request review.',
  406: 'WhatsApp has banned this number. Open WhatsApp on the phone and tap Request review.',
  440: 'This login is in use somewhere else. Close the other copy of this program, then open this one again.'
}

// ---------- what WhatsApp allows this account ----------

const lockText = () => `WhatsApp has stopped this number from starting new chats until ${new Date(lockUntil).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}. Send nothing until then: trying more can get it banned.`

function setLock({ isActive, timeEnforcementEnds }) {
  lockUntil = isActive ? new Date(timeEnforcementEnds || Date.now() + 60 * MINUTE).getTime() : 0
  if (isActive) {
    bulkDay.trouble = true
    pauseBulk(lockText())
  }
  saveBulk()
}

function setQuota(cap) {
  const total = Number(cap?.total_quota)
  quotaLeft = total > 0 ? Math.max(0, total - Number(cap.used_quota || 0)) : Infinity
}

// WhatsApp answers these for the app's own screens. Without an answer, the limits here still hold.
async function askLimits(s) {
  try { await s.fetchAccountReachoutTimelock() } catch (e) { console.error('lock not known', e?.message) }
  try { setQuota(await s.fetchNewChatMessageCap()) } catch (e) { console.error('quota not known', e?.message) }
}

const online = () => !!sock && wa.connection === 'open'
const userOf = (jid) => String(jid || '').split('@')[0].split(':')[0]

function shortError(e) {
  const msg = e?.output?.payload?.message || e?.message || String(e)
  return msg.length > 200 ? msg.slice(0, 197) + '...' : msg
}

// ---------- contacts ----------

const CONTACTS_FILE = join(DATA_DIR, 'contacts.json')
const saveContacts = saver(CONTACTS_FILE, () => [...contacts])

// WhatsApp sends the linked phone's saved contacts after login, and later changes. Only people with a name are kept.
function addContacts(list) {
  let changed = false
  for (const c of list || []) {
    const jid = [c.phoneNumber, c.id].find(j => j?.endsWith('@s.whatsapp.net'))
    const phone = userOf(jid)
    if (!c.name || !phone || phone === userOf(wa.me) || contacts.get(phone)?.name === c.name || contacts.get(phone)?.device) continue
    contacts.set(phone, { name: c.name })
    changed = true
  }
  if (changed) { contactsRev++; saveContacts() }
}

// Another account has other contacts. The ones from a file or the phone itself stay.
function forgetWhatsAppContacts() {
  contacts = new Map([...contacts].filter(([, c]) => c.file || c.device))
  contactsRev++
  saveContacts()
}

// The Android app reads the phone's own contacts and sends them all each time, so deleted people disappear too
function setDeviceContacts(people) {
  const before = JSON.stringify([...contacts])
  contacts = new Map([...contacts].filter(([, c]) => !c.device))
  for (const p of people) {
    try { contacts.set(cleanPhone(String(p.phone)), { name: String(p.name || p.phone).slice(0, 200), device: true }) } catch { /* a short code like 1122 */ }
  }
  if (JSON.stringify([...contacts]) !== before) { contactsRev++; saveContacts() }
  return [...contacts.values()].filter(c => c.device).length
}

// The file a phone's Contacts app makes with Export (.vcf)
function importVcard(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n')
    .replace(/^[^\n:]*QUOTED-PRINTABLE[^\n:]*:(?:[^\n]*=\n)+/gim, m => m.replace(/=\n/g, '')) // long names run over several lines
    .replace(/\n[ \t]/g, '').split('\n')
  const decode = (head, value) => {
    if (!/QUOTED-PRINTABLE/i.test(head)) return value.replace(/\\([,;\\])/g, '$1')
    return Buffer.from(value.replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8')
  }
  let name = ''
  let phones = []
  let found = 0
  for (const line of lines) {
    const at = line.indexOf(':')
    const head = line.slice(0, at)
    const field = head.split(';')[0].split('.').pop().toUpperCase()
    const value = line.slice(at + 1).trim()
    if (field === 'BEGIN') { name = ''; phones = [] }
    else if (field === 'FN') name = decode(head, value)
    else if (field === 'TEL') phones.push(value.replace(/^tel:/i, ''))
    else if (field === 'END') {
      for (const raw of phones) {
        try { contacts.set(cleanPhone(raw), { name: name || raw, file: true }); found++ } catch { /* a short code like 1122 */ }
      }
    }
  }
  if (!found) throw httpError(400, 'No phone numbers found in that file')
  contactsRev++
  saveContacts()
  return found
}

// ---------- photos, videos and files ----------

const files = new Map() // id -> { id, name, type, kind, size }: added in the app, not sent yet

// What WhatsApp already has, so a video goes up once and not once per person.
// It keeps files for a limited time, so after 12 hours it goes up again.
const uploads = new Map()
const uploaded = {
  get: (key) => { const u = uploads.get(key); return u && Date.now() - u.at < 12 * 60 * MINUTE ? u.value : undefined },
  set: (key, value) => { uploads.set(key, { value, at: Date.now() }) }
}

// Only what every phone can show opens as a photo or a video. The rest goes as a file.
const kindOf = (type) => type === 'image/jpeg' ? 'image' : ['video/mp4', 'video/3gpp'].includes(type) ? 'video' : 'file'

async function receiveMedia(req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].toLowerCase()
  let name = 'file'
  try { name = decodeURIComponent(String(req.headers['x-name'] || 'file')).replace(/[\\/\r\n]/g, ' ').slice(0, 150) } catch { /* keep "file" */ }
  const id = randomBytes(8).toString('hex')
  const path = join(MEDIA_DIR, id)
  let size = 0
  try {
    await pipeline(req, async function * (chunks) {
      for await (const c of chunks) {
        size += c.length
        if (size > MAX_MEDIA_BYTES) throw httpError(413, 'That file is larger than 64 MB')
        yield c
      }
    }, createWriteStream(path))
    if (!size) throw httpError(400, 'That file is empty')
  } catch (e) {
    await rm(path, { force: true })
    throw e
  }
  const media = { id, name, type: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream', kind: kindOf(type), size }
  // Only the new file and the one of the current send are still needed
  for (const old of await readdir(MEDIA_DIR)) if (old !== id && old !== bulk?.media?.id) await rm(join(MEDIA_DIR, old), { force: true })
  files.clear()
  files.set(id, media)
  return media
}

// The app adds what only a browser can work out: a tiny preview picture, the size and the length
function readMedia(raw) {
  if (!raw) return null
  const file = files.get(raw.id) || (bulk?.media?.id === raw.id && bulk.media)
  if (!file) throw httpError(400, 'Add the photo, video or file again')
  const number = (n) => Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
  const thumb = typeof raw.thumb === 'string' && raw.thumb.length < 60000 ? raw.thumb : undefined
  return { ...file, thumb, width: number(raw.width), height: number(raw.height), seconds: number(raw.seconds) }
}

function contentOf(text, media) {
  if (!media) return { text }
  const { kind, type, name, thumb, width, height, seconds } = media
  const url = join(MEDIA_DIR, media.id)
  const caption = text || undefined
  if (kind === 'file') return { document: { url }, mimetype: type, fileName: name, caption }
  const shared = { mimetype: type, caption, width, height, jpegThumbnail: thumb && Buffer.from(thumb, 'base64') }
  return kind === 'image' ? { image: { url }, ...shared } : { video: { url }, seconds, ...shared }
}

function readLink(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const link = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s
  let host = ''
  try { const u = new URL(link); if (/^https?:$/.test(u.protocol)) host = u.hostname } catch { /* not a link */ }
  if (!host.includes('.') || /\s/.test(s)) throw httpError(400, 'That link does not look right. It should be like https://yourshop.pk')
  return link
}

// ---------- bulk sending: a CSV of numbers and messages, one person at a time ----------

const BULK_FILE = join(DATA_DIR, 'bulk.json')

async function loadBulk() {
  if (!existsSync(BULK_FILE)) return
  try {
    const saved = JSON.parse(await readFile(BULK_FILE, 'utf8'))
    bulk = saved.bulk || null
    bulkDay = { ...bulkDay, ...saved.day }
    known = new Set(saved.known || [])
    lockUntil = saved.lockUntil || 0
    bulkLastAt = saved.lastAt || 0
    optOuts = new Set(saved.optOuts || [])
    if (saved.pace) { Object.assign(pace, { auto: false }, saved.pace); paceChosen = true }
    // Cut off mid-message: not sent again by itself, so nobody gets it twice
    for (const r of bulk?.rows || []) {
      if (r.status === 'sending') Object.assign(r, { status: 'unsure', error: 'Cut off while sending: it may or may not have arrived' })
    }
  } catch (e) {
    console.error('Could not read data/bulk.json, starting fresh:', e.message)
  }
}

const saveBulk = saver(BULK_FILE, () => ({ bulk, day: bulkDay, lastAt: bulkLastAt, optOuts: [...optOuts], known: [...known], lockUntil, ...(paceChosen && { pace }) }))

// Rows of cells. Handles quotes, line breaks inside quotes, and Excel's semicolon or tab files.
function parseCsv(raw) {
  const s = String(raw || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const head = s.split('\n', 1)[0]
  const sep = [',', ';', '\t'].map(c => [c, head.indexOf(c)]).filter(x => x[1] >= 0).sort((a, b) => a[1] - b[1])[0]?.[0] || ','
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c !== '"') cell += c
      else if (s[i + 1] === '"') { cell += '"'; i++ }
      else quoted = false
    }
    else if (c === '"' && !cell.trim()) { quoted = true; cell = '' }
    else if (c === sep) { row.push(cell); cell = '' }
    else if (c === '\n') { rows.push([...row, cell]); row = []; cell = '' }
    else cell += c
  }
  return [...rows, [...row, cell]]
}

function cleanPhone(raw) {
  if (/\de\+?\d/i.test(raw)) throw new Error('Excel shortened this number. Format the column as Text, type it again and save.')
  const d = raw.replace(/\D/g, '')
  // Excel drops the first 0 of 0300 1234567, which would otherwise look like a foreign number
  return normalizePhone(d.length === 10 && d.startsWith('3') ? '0' + d : raw)
}

// People picked from the contacts get the message for everyone. In a CSV, column 1 is the number and column 2
// that person's own message; if it is empty, they get the message for everyone.
function readBulk({ phones, csv, message, link, media }) {
  const everyone = String(message || '').trim()
  const extra = readLink(link)
  const rows = []
  const bad = []
  const seen = new Set()
  let duplicates = 0
  let optedOut = 0
  const picked = (Array.isArray(phones) ? phones : []).map(p => [String(p)])
  const lines = parseCsv(csv)
  ;[...lines, ...picked].forEach((cells, i) => {
    const first = cells[0].trim()
    if (!cells.some(c => c.trim())) return
    if (i === 0 && !/\d/.test(first)) return // the header
    try {
      const phone = cleanPhone(first)
      const text = [((cells[1] || '').trim() || everyone).slice(0, 4000), extra].filter(Boolean).join('\n\n')
      if (!text && !media) throw new Error('No message for this number')
      if (optOuts.has(phone)) { optedOut++; return }
      if (seen.has(phone + text)) { duplicates++; return }
      seen.add(phone + text)
      rows.push({ phone, text, status: 'waiting' })
    } catch (e) { bad.push({ row: i + 1, value: first.slice(0, 40), why: e.message }) }
  })
  if (picked.length && !everyone && !extra && !media) throw httpError(400, 'Write a message, or add a photo, video, file or link')
  rows.sort((a, b) => known.has(b.phone) - known.has(a.phone)) // people who write to him first: they are the least likely to report it
  if (rows.length > BULK_MAX_ROWS) throw httpError(400, `That is ${rows.length} messages. The most in one go is ${BULK_MAX_ROWS}.`)
  return { rows, bad, duplicates, optedOut }
}

const bulkActive = () => ['running', 'paused'].includes(bulk?.status)
const today = () => new Date(Date.now()).toDateString()

// Tomorrow's automatic limits. A bad day halves both. After a good day, each one that was used up grows.
function nextDay({ limit, freshLimit, count, fresh, delivered, stops, trouble, me }) {
  const bad = trouble || (count >= 30 && (delivered < count * 0.5 || stops > count * 0.03))
  const good = !bad && delivered >= count * 0.8 && stops <= count * 0.02
  if (bad) {
    limit = Math.max(AUTO.known.least, Math.round(limit / 2))
    freshLimit = Math.max(AUTO.fresh.least, Math.round(freshLimit / 2))
  } else if (good) {
    if (count - fresh >= limit * 0.8) limit = Math.min(AUTO.known.most, limit * 2)
    if (fresh >= freshLimit * 0.8) freshLimit = Math.min(AUTO.fresh.most, freshLimit + 10)
  }
  return newDay(today(), limit, freshLimit, me)
}

// The gap and the limit in use now
function paceNow() {
  if (bulkDay.day !== today()) bulkDay = nextDay(bulkDay)
  return pace.auto ? { gap: AUTO.gap, perDay: bulkDay.limit } : pace
}
// How many more can go today: to people who wrote before, and to new people. With a limit he set himself, it is one number for all.
function leftNow() {
  const { perDay } = paceNow()
  if (!pace.auto) { const left = Math.max(0, perDay - bulkDay.count); return { known: left, fresh: Math.min(left, quotaLeft) } }
  return { known: Math.max(0, perDay - (bulkDay.count - bulkDay.fresh)), fresh: Math.min(quotaLeft, Math.max(0, bulkDay.freshLimit - bulkDay.fresh)) }
}
const bulkLeftToday = () => leftNow().known

// The next person who can still get it today
function nextRow(b) {
  const left = leftNow()
  return b.rows.find(r => r.status === 'waiting' && (optOuts.has(r.phone) || (known.has(r.phone) ? left.known : left.fresh) > 0))
}

// Another number starts from the beginning: WhatsApp doesn't know it for sending much yet
function setAccount(me) {
  if (bulkDay.me && bulkDay.me !== me) {
    bulkDay = newDay(today(), AUTO.known.first, AUTO.fresh.first, me)
    known.clear()
    lockUntil = 0
    quotaLeft = Infinity
  }
  bulkDay.me = me
  saveBulk()
}

// Signs that people don't want this, or that WhatsApp holds the messages back. Better to stop than to be reported.
function warningSign(b) {
  const sent = b.rows.filter(r => r.status === 'sent' && r.at > (b.checkedAt || 0))
  const stops = sent.filter(r => optOuts.has(r.phone)).length
  if (stops >= 3 && stops > sent.length * 0.03) return `${stops} people replied STOP. Check the message, and that these people asked for it, before you resume.`
  const old = sent.filter(r => Date.now() - r.at > 30 * MINUTE)
  if (old.length >= 30 && old.filter(r => r.ack).length < old.length / 2) {
    return 'Fewer than half of the messages are arriving. WhatsApp may be holding them back. Wait until tomorrow before you resume.'
  }
  return null
}

function pauseBulk(reason = null) {
  if (bulk?.status !== 'running') return
  bulk.status = 'paused'
  bulk.error = reason
  bulkFails = 0
  saveBulk()
}

function startBulk(body) {
  if (bulkActive()) throw httpError(409, 'A bulk send is already going. Stop it first.')
  if (!online()) throw httpError(409, 'Log in to WhatsApp first')
  if (lockUntil > Date.now()) throw httpError(409, lockText())
  if (body.agreed !== true) throw httpError(400, 'Confirm that these people know you and agreed to get messages')
  const { rows } = readBulk(body)
  const media = readMedia(body.media)
  if (!rows.length) throw httpError(400, 'Nobody to send to')
  bulk = { id: randomBytes(5).toString('hex'), createdAt: Date.now(), status: 'running', error: null, media, rows }
  bulkFails = 0
  saveBulk()
}

function publicBulk() {
  if (!bulk) return null
  const count = (...s) => bulk.rows.filter(r => s.includes(r.status)).length
  const next = bulk.rows.findIndex(r => r.status === 'waiting' || r.status === 'sending')
  const at = next < 0 ? bulk.rows.length : next
  return {
    id: bulk.id, createdAt: bulk.createdAt, status: bulk.status, error: bulk.error, total: bulk.rows.length,
    text: bulk.rows[0].text.slice(0, 200), media: bulk.media && { kind: bulk.media.kind, name: bulk.media.name }, delivered: bulk.rows.filter(r => r.ack === 'delivered').length, read: bulk.rows.filter(r => r.ack === 'read').length,
    recent: bulk.rows.slice(Math.max(0, at - 6), at + 1).map(({ phone, status }) => ({ phone, status })),
    sent: count('sent'), failed: count('failed'), left: count('waiting', 'sending'), leftFresh: bulk.rows.filter(r => r.status === 'waiting' && !known.has(r.phone)).length,
    leftToday: count('sending') || nextRow(bulk) ? 1 : 0,
    problems: bulk.rows.filter(r => r.error).slice(0, 100).map(({ phone, error }) => ({ phone, error }))
  }
}

async function sendBulkRow(r, media) {
  if (optOuts.has(r.phone)) return Object.assign(r, { status: 'skipped', error: 'Asked for no more messages' })
  r.status = 'sending'
  bulkLastAt = Date.now()
  const isFresh = !known.has(r.phone)
  await saveBulk() // on disk before it is sent, so a restart never sends it again
  const s = sock
  let tried = false
  try {
    const found = await s.onWhatsApp(r.phone)
    if (!found) throw new Error('WhatsApp did not answer')
    if (!found[0]?.exists) return Object.assign(r, { status: 'invalid', error: 'Not on WhatsApp' })
    tried = true
    bulkDay.count++
    if (isFresh) { bulkDay.fresh++; quotaLeft-- }
    const sent = await s.sendMessage(found[0].jid, contentOf(r.text, media))
    Object.assign(r, { status: 'sent', error: null, id: sent?.key?.id, at: Date.now() })
  } catch (e) {
    const reason = shortError(e)
    const slowed = reason.includes('rate-overlimit')
    // Nothing was sent if WhatsApp refused or only the number lookup failed, so that person keeps their turn
    if (slowed || !tried) r.status = 'waiting'
    else Object.assign(r, { status: 'failed', error: reason })
    if (slowed) bulkDay.trouble = true
    if (slowed) pauseBulk('WhatsApp is slowing this number down. Wait until tomorrow, then tap Resume.')
    else if (++bulkFails >= BULK_FAILS_IN_A_ROW) pauseBulk(`${BULK_FAILS_IN_A_ROW} tries in a row failed: ${reason}`)
  }
}

let bulkBusy = false
async function bulkTick() {
  const b = bulk
  if (bulkBusy || b?.status !== 'running' || !online() || Date.now() - bulkLastAt < paceNow().gap * 1000) return
  if (lockUntil > Date.now()) return pauseBulk(lockText())
  if (b.rows.some(x => x.status === 'waiting') && !nextRow(b)) return // today's limit
  bulkBusy = true
  try {
    const warning = warningSign(b)
    if (warning) {
      bulkDay.trouble = true
      return pauseBulk(warning)
    }
    const r = nextRow(b)
    if (r) await sendBulkRow(r, b.media)
    if (b.status === 'running' && !b.rows.some(x => x.status === 'waiting')) {
      b.status = 'done'
    }
    await saveBulk()
  } catch (e) {
    console.error('bulk', e)
    pauseBulk('Could not save progress, so it stopped to avoid sending twice.')
  } finally {
    bulkBusy = false
  }
}

// WhatsApp can refuse a message after taking it. 463: this account may not start new chats now.
function onRefused(r, code) {
  Object.assign(r, { id: null, at: null })
  if (bulk.status === 'done') bulk.status = 'running' // it was the last one
  if (code === '463') {
    r.status = 'waiting' // they didn't get it, so they keep their turn
    setLock({ isActive: true, timeEnforcementEnds: lockUntil > Date.now() ? lockUntil : null })
  } else {
    Object.assign(r, { status: 'failed', error: `WhatsApp refused it (${code || 'no reason given'})` })
    if (++bulkFails >= BULK_FAILS_IN_A_ROW) pauseBulk(`WhatsApp refused ${BULK_FAILS_IN_A_ROW} messages in a row.`)
  }
}

// WhatsApp says when a message reached the phone (3) and when it was opened (4, or 5)
function onStatus(updates) {
  let changed = false
  for (const { key, update } of updates || []) {
    if (update?.status === 0) {
      const refused = key?.id && bulk?.rows.find(x => x.id === key.id && x.status === 'sent')
      if (refused) { onRefused(refused, update.messageStubParameters?.[0]); changed = true }
      continue
    }
    const ack = update?.status >= 4 ? 'read' : update?.status === 3 ? 'delivered' : null
    const r = ack && key?.id && bulk?.rows.find(x => x.id === key.id)
    if (!r || r.ack === 'read' || r.ack === ack) continue
    bulkFails = 0
    if (!r.ack && new Date(r.at).toDateString() === bulkDay.day) bulkDay.delivered++
    r.ack = ack
    changed = true
  }
  if (changed) saveBulk()
}

// The number that wrote in a private chat. WhatsApp may give a hidden id (lid) instead of it.
async function senderOf(key) {
  let from = [key.remoteJid, key.remoteJidAlt].find(j => j?.endsWith('@s.whatsapp.net'))
  if (!from && key.remoteJid?.endsWith('@lid')) from = await sock?.signalRepository?.lidMapping?.getPNForLID(key.remoteJid)
  return userOf(from)
}

// Older messages, which come after the login: who has written to this account before
async function onHistory({ contacts: list, messages }) {
  addContacts(list)
  const keys = new Map((messages || []).filter(m => m.key && !m.key.fromMe).map(m => [m.key.remoteJid, m.key]))
  try {
    for (const key of keys.values()) { const phone = await senderOf(key); if (phone) known.add(phone) }
    await saveBulk()
  } catch (e) { console.error('history', e?.message) }
}

// Someone answers just "STOP" in their own chat: they get no more bulk messages. Anyone else who writes is someone he talks to.
async function onIncoming({ messages }) {
  for (const { key, message } of messages || []) {
    if (!key || key.fromMe) continue
    const text = message?.conversation || message?.extendedTextMessage?.text || ''
    const stop = /^\W*(stop|unsubscribe)\W*$/i.test(text)
    try {
      const phone = await senderOf(key)
      if (!phone || (stop ? optOuts : known).has(phone)) continue
      if (stop) {
        optOuts.add(phone)
        if (bulk?.rows.some(r => r.phone === phone && r.status === 'sent')) bulkDay.stops++
      } else known.add(phone)
      await saveBulk()
    } catch (e) { console.error('opt-out failed', e?.message) }
  }
}

// ---------- HTTP ----------

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

function readJson(req, limit = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > limit) { reject(httpError(413, 'Request too large')); req.destroy() } else chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(httpError(400, 'Bad request')) }
    })
    req.on('error', reject)
  })
}

// On every response: browsers must not guess file types, and the page's address (which can hold the key) is never sent to other sites
const SAFE = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin' }

function sendJson(res, status, body) {
  res.writeHead(status, { ...SAFE, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

// ---------- wrong keys ----------

// After 10 wrong keys from one address, that address is shut out for 15 minutes, right key or not,
// so guessing the key gets nowhere.
const LOCK_AFTER = 10
const LOCK_FOR = 15 * MINUTE
const wrongTries = new Map() // address -> { count, first, lockedUntil }

function clientAddress(req) {
  const direct = req.socket.remoteAddress || ''
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(direct)
  // Caddy, on this same machine, passes on who is really asking. Anyone else's claim is ignored.
  const forwarded = local ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : ''
  return forwarded || direct
}

function checkKey(req, given) {
  const who = clientAddress(req)
  const now = Date.now()
  const tries = wrongTries.get(who)
  if (tries?.lockedUntil > now) throw httpError(429, 'Too many wrong tries. Wait 15 minutes, then open the link again.')
  if (given === accessKey) return
  const t = tries && now - tries.first < LOCK_FOR ? tries : { count: 0, first: now }
  if (++t.count >= LOCK_AFTER) t.lockedUntil = now + LOCK_FOR
  wrongTries.set(who, t)
  if (wrongTries.size > 5000) {
    for (const [k, v] of wrongTries) if (now - v.first > LOCK_FOR && !(v.lockedUntil > now)) wrongTries.delete(k)
  }
  throw httpError(401, 'Open the link printed in the terminal, it includes the access key')
}

function publicState() {
  return {
    wa: { connection: wa.connection, me: wa.me, phone: wa.phone, linking: wa.linking, finishing: wa.finishing, pairingCode: wa.pairingCode, qr: wa.qr, error: wa.error },
    contacts: { count: contacts.size, rev: contactsRev },
    lockUntil: lockUntil > Date.now() ? lockUntil : null,
    pace: { ...paceNow(), auto: pace.auto, most: AUTO.known.most, freshPerDay: bulkDay.freshLimit, freshMost: AUTO.fresh.most, leftFresh: Math.min(leftNow().fresh, 1e6), gaps: GAPS, perDays: PER_DAY, leftToday: bulkLeftToday() },
    stopped: optOuts.size,
    bulk: publicBulk()
  }
}

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (d.length === 11 && d.startsWith('03')) d = '92' + d.slice(1) // Pakistani local format 03xx
  if (d.length < 10 || d.length > 15) throw httpError(400, 'Enter the full number with country code, like 923001234567')
  return d
}

async function handleApi(req, res, path) {
  checkKey(req, req.headers['x-key'])

  if (req.method === 'GET' && path === '/api/state') return sendJson(res, 200, publicState())

  if (req.method === 'POST' && path === '/api/link') {
    const { phone, qr } = await readJson(req)
    if (wa.connection === 'open') throw httpError(409, 'Already logged in. Log out first.')
    await (qr ? startLinking('qr', wa.phone) : startLinking('code', normalizePhone(phone)))
    return sendJson(res, 200, publicState())
  }

  if (req.method === 'POST' && path === '/api/unlink') {
    await unlink()
    return sendJson(res, 200, publicState())
  }

  if (req.method === 'GET' && path === '/api/contacts') {
    const people = [...contacts].map(([phone, { name }]) => ({ phone, name, stopped: optOuts.has(phone) }))
    return sendJson(res, 200, { rev: contactsRev, people: people.sort((a, b) => a.name.localeCompare(b.name)) })
  }

  if (req.method === 'POST' && path === '/api/contacts/import') {
    const { text, people } = await readJson(req)
    const found = Array.isArray(people) ? setDeviceContacts(people) : importVcard(text)
    return sendJson(res, 200, { ...publicState(), found })
  }

  if (req.method === 'POST' && path === '/api/media') return sendJson(res, 200, await receiveMedia(req))

  // How each person in the last send did, for Contacts
  if (req.method === 'GET' && path === '/api/bulk/rows') {
    return sendJson(res, 200, (bulk?.rows || []).map(({ phone, status }) => ({ phone, status })))
  }

  if (req.method === 'POST' && path === '/api/pace') {
    const { gap, perDay, auto } = await readJson(req)
    if (gap !== undefined && !GAPS.includes(gap)) throw httpError(400, 'Pick one of the listed gaps')
    if (perDay !== undefined && !PER_DAY.includes(perDay)) throw httpError(400, 'Pick one of the listed limits')
    Object.assign(pace, gap && { gap }, perDay && { perDay }, typeof auto === 'boolean' && { auto })
    paceChosen = true
    saveBulk()
    return sendJson(res, 200, publicState())
  }

  // To the account itself, so it lands in his own chat
  if (req.method === 'POST' && path === '/api/test') {
    if (!online()) throw httpError(409, 'Log in to WhatsApp first')
    const body = await readJson(req)
    const media = readMedia(body.media)
    const text = [String(body.message || '').trim().slice(0, 4000), readLink(body.link)].filter(Boolean).join('\n\n')
    if (!text && !media) throw httpError(400, 'Write a message, or add a photo, video, file or link')
    try { await sock.sendMessage(wa.me, contentOf(text, media)) } catch (e) { throw httpError(502, 'WhatsApp did not take it: ' + shortError(e)) }
    return sendJson(res, 200, { ok: true })
  }

  if (req.method === 'POST' && path === '/api/bulk/check') {
    const { rows, bad, duplicates, optedOut } = readBulk(await readJson(req))
    return sendJson(res, 200, {
      total: rows.length, badCount: bad.length, bad: bad.slice(0, 50), duplicates, optedOut,
      sample: rows.slice(0, 3).map(({ phone, text }) => ({ phone, text })),
      fresh: rows.filter(r => !known.has(r.phone)).length
    })
  }

  if (req.method === 'POST' && path === '/api/bulk/start') {
    startBulk(await readJson(req))
    return sendJson(res, 200, publicState())
  }

  const act = /^\/api\/bulk\/(pause|resume|stop|retry)$/.exec(path)?.[1]
  if (req.method === 'POST' && act) {
    if (act === 'retry' ? !bulk || bulk.status === 'stopped' : !bulkActive()) throw httpError(409, 'There is no bulk send to change')
    if (act === 'pause') pauseBulk()
    else if (act === 'stop') bulk.status = 'stopped'
    else {
      if (lockUntil > Date.now()) throw httpError(409, lockText())
      if (act === 'retry') for (const r of bulk.rows) if (r.status === 'failed') Object.assign(r, { status: 'waiting', error: null })
      bulk.status = 'running'
      bulk.error = null
      bulk.checkedAt = Date.now() // he has seen the warning, so only what goes out from now on counts
    }
    saveBulk()
    return sendJson(res, 200, publicState())
  }

  throw httpError(404, 'Not found')
}

const STATIC = {
  '/fonts/sans.woff2': ['fonts/sans.woff2', 'font/woff2'],
  '/fonts/mono-400.woff2': ['fonts/mono-400.woff2', 'font/woff2'],
  '/fonts/mono-500.woff2': ['fonts/mono-500.woff2', 'font/woff2'],
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/icons/icon-192.png': ['icons/icon-192.png', 'image/png'],
  '/icons/icon-512.png': ['icons/icon-512.png', 'image/png'],
  '/icons/maskable-512.png': ['icons/maskable-512.png', 'image/png'],
  '/icons/apple-180.png': ['icons/apple-180.png', 'image/png']
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname
  try {
    if (path.startsWith('/api/')) return await handleApi(req, res, path)
    const file = STATIC[path]
    if (req.method !== 'GET' || !file) throw httpError(404, 'Not found')
    const body = await readFile(join(PUBLIC_DIR, file[0]))
    res.writeHead(200, { ...SAFE, 'content-type': file[1], 'cache-control': 'no-cache' })
    res.end(body)
  } catch (e) {
    const status = e.status || 500
    if (status === 500) console.error(e)
    if (path.startsWith('/api/')) sendJson(res, status, { error: status === 500 ? 'Something went wrong on the server' : e.message })
    else { res.writeHead(status, { ...SAFE, 'content-type': 'text/plain' }); res.end(e.message) }
  }
})

await loadData()
await resume() // before the first screen, so the right one shows
setInterval(bulkTick, 1000)

server.listen(PORT, HOST, () => {
  console.log('\nWhatsApp bulk sender is running.\n')
  if (PUBLIC_URL === 'http://127.0.0.1') return // inside the Android app, where the key must not end up in a log
  if (PUBLIC_URL) {
    console.log('Open this on the phone, once:')
    console.log(`  ${PUBLIC_URL}/?key=${accessKey}\n`)
    return
  }
  console.log('Open one of these on your phone (same Wi-Fi as this laptop):')
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  http://${a.address}:${PORT}/?key=${accessKey}`)
    }
  }
  console.log(`On this laptop: http://localhost:${PORT}/?key=${accessKey}\n`)
  console.log('Keep this window open: messages go out only while it runs.\n')
})
