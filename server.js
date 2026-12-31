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
import { createHash, randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import makeWASocket, { useMultiFileAuthState, fetchLatestBaileysVersion, DEFAULT_CONNECTION_CONFIG, DisconnectReason, Browsers, jidNormalizedUser } from 'baileys'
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
const DAY = 24 * 60 * MINUTE
const envNumber = (name, fallback) => { const n = Number(process.env[name]); return process.env[name] && n >= 0 ? n : fallback }
// Between one person and the next, and the most in a day. Settings can change them, to one of these.
// auto: the daily limit follows how people take the messages (see nextLimit), and gap and perDay are not used.
const pace = { auto: !process.env.BULK_PER_DAY, gap: envNumber('BULK_GAP_SECONDS', 36), perDay: envNumber('BULK_PER_DAY', 100) }
const GAPS = [36, 60, 120] // the middle of each wait, see newWait(). 36 seconds: about 100 an hour. Up to 1.14 it was 10, which is 360 an hour.
const PER_DAY = [50, 100, 200, 500, 1000]
// People who never wrote to the account have their own small limit: WhatsApp restricts numbers that start many new
// chats, and others report it after 15 to 50 a day. People who wrote before are not new chats.
const AUTO = { gap: GAPS[0], known: { first: 250, least: 50, most: 1000 }, fresh: { first: 20, least: 10, most: 50 } } // known.most: for everyone together
// After WhatsApp restricts, warns or logs out the number: this long nobody new, and the limit grows by 50 a day only
const SLOW_FOR = 7 * DAY
const ANSWER_TIME = 10 * MINUTE // between one step of the limit and the next, so STOPs and refusals can come in
const PROOF_TIME = 2 * 60 * MINUTE // how long it waits, awake, for enough of them to arrive
// No messages at night, by this phone's clock: people who are woken up report the number
const QUIET = process.env.BULK_QUIET_HOURS === 'off' ? null : { from: 23 * 60 + 30, to: 6 * 60, text: '11:30 pm to 6 am' } // in minutes
const BULK_MAX_ROWS = 10000
const CHECK_AT_ONCE = 50 // numbers in one question to WhatsApp whether they exist, one question every CHECK_GAP
const CHECK_GAP = 3000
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
// it had to stop, and the automatic limits. A day is 24 hours from its first message (since): with the calendar's day, a
// send that reached the limit at 23:50 got a second full limit at midnight.
// slowUntil: see SLOW_FOR. warned: how far WhatsApp's warnings had gone, so each one stops a send once.
const newDay = (limit, freshLimit, me) => ({ since: 0, limit, freshLimit, me, count: 0, fresh: 0, delivered: 0, stops: 0, trouble: false, slowUntil: 0, warned: 0 })
let bulkDay = newDay(AUTO.known.first, AUTO.fresh.first, null)
let otherDays = {} // account -> its day, so logging in to another one and back is not a way around the limit
let lockUntil = 0 // WhatsApp lets this account start no new chats until then
let lockWhy = null // its reason, in WhatsApp's own word
let notes = [] // what WhatsApp did to this number, with its reason: { at, what }, the newest last
let sentTo = new Map() // message (see keyOf) -> the numbers that got it in earlier sends. The current one is in bulk.rows.
let quotaLeft = Infinity // messages to new people WhatsApp still allows, for accounts where it sets a number
let reconnectIn = 2000
let known = new Map() // numbers that have written to this account -> when last, in seconds: they get a send first
let bulkLastAt = 0
// Each wait is a new random one, up to a sixth shorter or longer than the gap: 30 to 42 seconds for 36. The owner asked for it.
const newWait = () => 5 / 6 + Math.random() / 3
let waitFactor = 1
let checkedAt = 0 // when WhatsApp was last asked which numbers exist
let tokensRead = -1 // the login (loginId) whose saved contact tokens were read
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
  await loadSent()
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
    const save = () => {
      credsSaved = credsSaved.then(() => mine === loginId && saveCreds()).catch(e => console.error('login not saved', e?.message))
    }
    // WhatsApp refuses (error 405) a version that is too old, so a new login looks up the current one. It then keeps that
    // one until it is refused: others saw WhatsApp remove the device when it came back with another version.
    // If the lookup fails, this is the version that came with the library.
    auth.creds.waVersion ??= (await Promise.race([fetchLatestBaileysVersion(), new Promise(r => setTimeout(r, 8000, DEFAULT_CONNECTION_CONFIG))])).version
    const s = makeWASocket({
      auth,
      logger,
      version: auth.creds.waVersion,
      browser: Browsers.macOS('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      mediaCache: uploaded
    })
    sock = s
    if (wa.connection === 'disconnected') wa.connection = 'starting'

    s.ev.on('creds.update', save)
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
        readTokens(auth.keys)
        console.log('Linked as', wa.me)
      }

      if (connection === 'close') {
        const error = lastDisconnect?.error
        // The network can refuse with 401 or 403 too. Only from WhatsApp itself do they mean logged out or banned.
        const code = error?.message?.startsWith('WebSocket Error') ? DisconnectReason.timedOut : error?.output?.statusCode
        const why = error?.data?.attrs?.type || code
        console.log('Connection closed', why, 'version', auth.creds.waVersion.join('.'))
        sock = null
        if (code === 405) { delete auth.creds.waVersion; save() }
        if (code === DisconnectReason.restartRequired) {
          // What WhatsApp sends right after the code or QR is accepted: connect again to finish
          Object.assign(wa, { linking: null, finishing: true, pairingCode: null, qr: null, connection: 'starting' })
          setTimeout(connect, 500)
        } else if (code === DisconnectReason.loggedOut) {
          pauseBulk('WhatsApp was logged out. Log in again, then tap Resume.')
          if (!wa.linking && !wa.finishing) { // he didn't do it in the app, so it can be a restriction
            note(`Logged the app out (${why})`)
            slowDown(AUTO.known.least)
          }
          forgetWhatsAppContacts()
          await stopLinking(wa.linking || wa.finishing ? 'WhatsApp did not accept the login. Try again.' : `WhatsApp logged the app out (${why}). If WhatsApp shows a restriction, wait until it ends. Then log in again. Sending starts slowly.`)
        } else if (REFUSED[code]) {
          // Trying again and again would only make it worse. The login is kept, for when the ban is over.
          pauseBulk(REFUSED[code])
          if (code !== 440) { note(`Banned the number (${code})`); slowDown(AUTO.known.least) }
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
  if (!existsSync(AUTH_DIR)) return
  try {
    // Read by the library: if the app was closed while saving, it takes the copy from before that
    const { me, pairingCode, account } = (await useMultiFileAuthState(AUTH_DIR)).state.creds
    if (!account) {
      if (!pairingCode || !me?.id) return stopLinking(null) // nothing to carry on with
      const file = join(AUTH_DIR, 'creds.json')
      linkSince = (await stat(existsSync(file) ? file : file + '.bak')).mtimeMs
      if (Date.now() - linkSince > LINK_FOR) return stopLinking(null)
      wa = { ...blankWa(), connection: 'pairing', linking: 'code', phone: userOf(me.id), pairingCode }
    }
  } catch (e) {
    console.error('Could not read the saved login:', e?.message)
    wa.error = 'Could not read the saved login. Close the app and open it again. If this stays, log in again.' // not removed: it may be readable next time
    return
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

const lockText = () => `WhatsApp has stopped this number from starting new chats until ${new Date(lockUntil).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}. Send nothing until then: trying more can get it banned.${lockWhy ? ` Its reason: ${reasonText(lockWhy)}.` : ''}`

// WhatsApp explains these nowhere, so its own word is always shown too
const reasonText = (why) => ({ BIZ_QUALITY: 'message quality, which can mean blocks and reports', WEB_COMPANION_ONLY: 'only linked devices, such as this app, are stopped' }[why] || (why.startsWith('BIZ_COMMERCE') ? 'something in the messages that may not be sold on WhatsApp' : 'not explained')) + ` (${why})`

function setLock({ isActive, timeEnforcementEnds, enforcementType }) {
  const isNew = !(lockUntil > Date.now()) // WhatsApp tells it again at every login
  lockUntil = isActive ? new Date(timeEnforcementEnds || Date.now() + 60 * MINUTE).getTime() : 0
  if (isActive) {
    const why = enforcementType && enforcementType !== 'DEFAULT' ? enforcementType : null
    if (isNew || (why && why !== lockWhy)) {
      lockWhy = why
      note(`Restricted the number: ${why ? reasonText(why) : 'no reason given'}`)
      slowDown(AUTO.known.least)
    }
    bulkDay.trouble = true
    pauseBulk(lockText())
  }
  saveBulk()
}

function note(what) {
  console.log('WhatsApp:', what)
  notes = [...notes, { at: Date.now(), what }].slice(-20)
}

const isSlow = () => bulkDay.slowUntil > Date.now()
function slowDown(limit) {
  bulkDay.trouble = true
  bulkDay.limit = Math.min(bulkDay.limit, limit)
  bulkDay.slowUntil = Math.max(Date.now(), lockUntil) + SLOW_FOR
  saveBulk()
}

const WARNINGS = ['FIRST_WARNING', 'SECOND_WARNING', 'CAPPED']

function setQuota(cap) {
  const total = Number(cap?.total_quota)
  quotaLeft = total > 0 ? Math.max(0, total - Number(cap.used_quota || 0)) : Infinity
  if (!cap?.capping_status) return
  const level = WARNINGS.indexOf(cap.capping_status) + 1
  if (level > (bulkDay.warned || 0)) { // a day saved by an earlier version has none
    note(`Warned about starting new chats (${cap.capping_status})`)
    slowDown(bulkDay.limit)
    pauseBulk(`WhatsApp warned this number about starting new chats (${cap.capping_status}), so it stopped. New people now wait a week. Tap Resume to go on with people who wrote to you.`)
  }
  bulkDay.warned = level
  saveBulk()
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

// Only what every phone can show opens as a photo or a video, and only Ogg plays as a voice note. The rest goes as a file.
const kindOf = (type) => type === 'image/jpeg' ? 'image' : type === 'audio/ogg' ? 'voice' : ['video/mp4', 'video/3gpp'].includes(type) ? 'video' : 'file'

async function receiveMedia(req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].toLowerCase()
  let name = 'file'
  try { name = decodeURIComponent(String(req.headers['x-name'] || 'file')).replace(/[\\/\r\n]/g, ' ').slice(0, 150) } catch { /* keep "file" */ }
  const id = randomBytes(8).toString('hex')
  const path = join(MEDIA_DIR, id)
  let size = 0
  const hash = createHash('sha256')
  try {
    await pipeline(req, async function * (chunks) {
      for await (const c of chunks) {
        size += c.length
        if (size > MAX_MEDIA_BYTES) throw httpError(413, 'That file is larger than 64 MB')
        hash.update(c)
        yield c
      }
    }, createWriteStream(path))
    if (!size) throw httpError(400, 'That file is empty')
  } catch (e) {
    await rm(path, { force: true })
    throw e
  }
  const media = { id, name, type: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream', kind: kindOf(type), size, hash: hash.digest('hex') }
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
  const waveform = Array.isArray(raw.waveform) && raw.waveform.length === 64 ? raw.waveform.map(n => Math.min(100, Math.max(0, Number(n) || 0))) : undefined
  return { ...file, thumb, waveform, width: number(raw.width), height: number(raw.height), seconds: number(raw.seconds) }
}

function contentOf(text, media, preview) {
  if (!media) return { text, linkPreview: preview && firstLink(text) === preview.link ? cardOf(preview) : null }
  const { kind, type, name, thumb, waveform, width, height, seconds } = media
  const url = join(MEDIA_DIR, media.id)
  const caption = text || undefined
  if (kind === 'file') return { document: { url }, mimetype: type, fileName: name, caption }
  if (kind === 'voice') return { audio: { url }, ptt: true, mimetype: 'audio/ogg; codecs=opus', seconds, waveform: waveform && Uint8Array.from(waveform) }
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

// ---------- the card under a link: title, text and a small picture ----------

// The library needs extra packages for this that the phone can't run. The screens make the picture small.
const firstLink = (text) => /(?:https?:\/\/|www\.)[^\s<>"]+/i.exec(text)?.[0].replace(/[.,;:!?)\]'*_~،۔؟]+$/, '') || null
const cardOf = ({ link, title, description, thumb }) => ({ 'canonical-url': link, 'matched-text': link, title, description, jpegThumbnail: thumb && Buffer.from(thumb, 'base64') })

function readPreview(raw) {
  if (typeof raw?.link !== 'string' || typeof raw.title !== 'string') return null
  return { link: raw.link.slice(0, 2000), title: raw.title.slice(0, 300), description: String(raw.description || '').slice(0, 500), thumb: typeof raw.thumb === 'string' && raw.thumb.length < 60000 ? raw.thumb : undefined }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const plain = (html) => String(html || '').replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(\w+));/gi, (all, d, x, name) => {
  const code = d ? Number(d) : parseInt(x, 16)
  return name ? ENTITIES[name.toLowerCase()] ?? all : code <= 0x10ffff ? String.fromCodePoint(code) : all
}).replace(/\s+/g, ' ').trim()

// At most `most` bytes: a page is cut there, as what matters is at its top; a picture that is larger is left out
async function download(url, most, cut) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { accept: '*/*', 'user-agent': 'Mozilla/5.0 (compatible; LinkPreview)' } })
  if (!res.ok || !res.body) throw new Error('answered ' + res.status)
  const chunks = []
  let size = 0
  for await (const c of res.body) {
    chunks.push(c)
    if ((size += c.length) > most) { if (cut) break; throw new Error('too large') }
  }
  return { url: res.url, type: String(res.headers.get('content-type') || '').split(';')[0], body: Buffer.concat(chunks) }
}

// null: this page has no card, or can't be reached. The message then goes with just the link.
async function previewOf(link) {
  try {
    const page = await download(/^www\./i.test(link) ? 'https://' + link : link, 1024 * 1024, true)
    const html = page.body.toString('utf8')
    const meta = {}
    for (const [tag] of html.matchAll(/<meta\s[^>]*>/gi)) {
      const at = Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)].map(m => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4]]))
      const name = String(at.property || at.name || '').toLowerCase()
      if (at.content && !meta[name]) meta[name] = plain(at.content)
    }
    const title = meta['og:title'] || meta['twitter:title'] || plain(/<title[^>]*>([^<]*)</i.exec(html)?.[1])
    if (!title) return null
    let image = null
    try {
      const picture = meta['og:image'] || meta['og:image:url'] || meta['twitter:image']
      const file = picture && await download(new URL(picture, page.url), 5 * 1024 * 1024)
      if (file && /^image\/[\w.+-]+$/.test(file.type)) image = `data:${file.type};base64,${file.body.toString('base64')}`
    } catch (e) { console.error('no picture for the link', e?.message) }
    return { link, title, description: meta['og:description'] || meta.description || '', image }
  } catch (e) {
    console.error('no preview for the link', e?.message)
    return null
  }
}

// ---------- bulk sending: a CSV of numbers and messages, one person at a time ----------

const BULK_FILE = join(DATA_DIR, 'bulk.json')

async function loadBulk() {
  if (!existsSync(BULK_FILE)) return
  try {
    const saved = JSON.parse(await readFile(BULK_FILE, 'utf8'))
    bulk = saved.bulk || null
    bulkDay = { ...bulkDay, since: saved.lastAt || 0, ...saved.day } // up to 1.8 a day had no `since`
    otherDays = saved.otherDays || {}
    known = new Map((saved.known || []).map(k => Array.isArray(k) ? k : [k, 0])) // up to 1.9 only the number
    lockUntil = saved.lockUntil || 0
    bulkLastAt = saved.lastAt || 0
    optOuts = new Set(saved.optOuts || [])
    lockWhy = saved.lockWhy || null
    notes = saved.notes || []
    if (saved.pace) { Object.assign(pace, { auto: false }, saved.pace, { gap: Math.max(GAPS[0], saved.pace.gap) }); paceChosen = true }
    // Cut off mid-message: not sent again by itself, so nobody gets it twice
    for (const r of bulk?.rows || []) {
      if (r.status === 'sending') Object.assign(r, { status: 'unsure', error: 'Cut off while sending: it may or may not have arrived' })
    }
    if (bulk?.media && !bulk.media.hash) { // up to 1.13
      try { bulk.media.hash = createHash('sha256').update(await readFile(join(MEDIA_DIR, bulk.media.id))).digest('hex') } catch (e) { console.error('last photo or file not read', e.message) }
    }
    // Up to 1.13 a restriction was not kept, and 2,500 a day got a number restricted: so the update starts slowly
    if (!saved.notes) slowDown(AUTO.known.least)
  } catch (e) {
    console.error('Could not read data/bulk.json, starting fresh:', e.message)
  }
}

// ---------- who already got a message ----------

const SENT_FILE = join(DATA_DIR, 'sent.json') // apart from bulk.json, which is written after every message
const saveSent = saver(SENT_FILE, () => [...sentTo].map(([key, phones]) => [key, [...phones]]))

async function loadSent() {
  try {
    if (existsSync(SENT_FILE)) sentTo = new Map(JSON.parse(await readFile(SENT_FILE, 'utf8')).map(([key, phones]) => [key, new Set(phones)]))
  } catch (e) { console.error('Could not read data/sent.json:', e.message) }
}

// The same photo, video or file is the same message, whatever is written under it. Without one, the text is what counts.
const keyOf = (text, media) => media?.hash || createHash('sha256').update(text).digest('hex')

// The current send's people join the earlier ones when the next send starts. Until then WhatsApp can still refuse a message.
const gotIt = (b) => (b?.rows || []).filter(r => ['sent', 'unsure', 'sending'].includes(r.status)).map(r => [keyOf(r.text, b.media), r.phone])
function rememberSent() {
  for (const [key, phone] of gotIt(bulk)) sentTo.set(key, (sentTo.get(key) || new Set()).add(phone))
  saveSent()
}

const saveBulk = saver(BULK_FILE, () => ({ bulk, day: bulkDay, otherDays, lastAt: bulkLastAt, optOuts: [...optOuts], known: [...known], lockUntil, lockWhy, notes, ...(paceChosen && { pace }) }))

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
  raw = raw.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, c => c.charCodeAt(0) & 15) // Arabic and Urdu digits
  if (/\de\+?\d/i.test(raw)) throw new Error('Excel shortened this number. Format the column as Text, type it again and save.')
  const d = raw.replace(/\D/g, '')
  // Excel drops the first 0 of 0300 1234567, which would otherwise look like a foreign number
  return normalizePhone(d.length === 10 && d.startsWith('3') ? '0' + d : raw)
}

// People picked from the contacts get the message for everyone. In a CSV, column 1 is the number and column 2
// that person's own message; if it is empty, they get the message for everyone.
function readBulk({ phones, csv, message, link, media: rawMedia, skipSent }) {
  const media = readMedia(rawMedia)
  const everyone = String(message || '').trim()
  const extra = readLink(link)
  const rows = []
  const bad = []
  const seen = new Set()
  let duplicates = 0
  let optedOut = 0
  let sentBefore = 0
  const lastGot = new Set(gotIt(bulk).map(String))
  const picked = (Array.isArray(phones) ? phones : []).map(p => [String(p)])
  const lines = parseCsv(csv)
  ;[...lines, ...picked].forEach((cells, i) => {
    const first = cells[0].trim()
    if (!cells.some(c => c.trim())) return
    if (i === 0 && !/\d/.test(first)) return // the header
    try {
      const phone = cleanPhone(first)
      const own = (cells[1] || '').trim() || everyone
      if (own.length > 4000) throw new Error('This message is longer than 4,000 characters')
      const text = [own, extra].filter(Boolean).join('\n\n')
      if (text && media?.kind === 'voice') throw httpError(400, VOICE_ALONE)
      if (!text && !media) throw new Error('No message for this number')
      if (optOuts.has(phone)) { optedOut++; return }
      if (seen.has(phone + text)) { duplicates++; return }
      seen.add(phone + text)
      const key = keyOf(text, media)
      if (sentTo.get(key)?.has(phone) || lastGot.has(String([key, phone]))) {
        sentBefore++
        if (skipSent) return
      }
      rows.push({ phone, text, status: 'waiting' })
    } catch (e) {
      if (e.message === VOICE_ALONE) throw e
      bad.push({ row: i + 1, value: first.slice(0, 40), why: e.message })
    }
  })
  if (picked.length && !everyone && !extra && !media) throw httpError(400, 'Write a message, or add a photo, video, file or link')
  // People who write to him first, the latest before the rest: they are the most likely to be there and the least to report it
  const rank = (r) => known.has(r.phone) ? known.get(r.phone) + 1 : 0
  rows.sort((a, b) => rank(b) - rank(a))
  if (rows.length > BULK_MAX_ROWS) throw httpError(400, `That is ${rows.length} messages. The most in one go is ${BULK_MAX_ROWS}.`)
  return { rows, bad, duplicates, optedOut, sentBefore, media }
}
const VOICE_ALONE = 'A voice note goes on its own. Remove the text and the link, also from the CSV file, or remove the voice note.'

const bulkActive = () => ['running', 'paused'].includes(bulk?.status)

const wellReceived = ({ count, delivered, stops, trouble }) => !trouble && delivered >= count * 0.8 && stops <= count * 0.02

// The limit for people who wrote before was used up: did it go well? Then it doubles right away, not only tomorrow.
const limitUsed = () => pace.auto && !isSlow() && bulkDay.limit < AUTO.known.most && bulkDay.count > 0 && bulkDay.count - bulkDay.fresh >= bulkDay.limit
function growLimit() {
  if (!limitUsed() || !wellReceived(bulkDay) || Date.now() - bulkLastAt < ANSWER_TIME) return
  bulkDay.limit = Math.min(AUTO.known.most, bulkDay.limit * 2)
}

// What it waits for before the next step, or null
function proofNeeded(b) {
  if (b.status !== 'running' || !limitUsed() || bulkDay.trouble || Date.now() - bulkLastAt > PROOF_TIME || !b.rows.some(r => r.status === 'waiting' && known.has(r.phone))) return null
  return { arrived: bulkDay.delivered, needed: Math.ceil(bulkDay.count * 0.8) }
}

// Tomorrow's automatic limits. A bad day halves both. After a good day, each one that was used up grows.
function nextDay({ limit, freshLimit, count, fresh, delivered, stops, trouble, me, slowUntil, warned }) {
  const bad = trouble || (count >= 30 && (delivered < count * 0.5 || stops > count * 0.03))
  const good = !bad && wellReceived({ count, delivered, stops, trouble })
  if (bad) {
    limit = Math.max(AUTO.known.least, Math.round(limit / 2))
    freshLimit = Math.max(AUTO.fresh.least, Math.round(freshLimit / 2))
  } else if (good) {
    if (count - fresh >= limit * 0.8) limit = Math.min(AUTO.known.most, isSlow() ? limit + AUTO.known.least : limit * 2)
    if (fresh >= freshLimit * 0.8) freshLimit = Math.min(AUTO.fresh.most, freshLimit + 10)
  }
  return { ...newDay(limit, freshLimit, me), slowUntil, warned }
}

// The gap and the limit in use now
function paceNow() {
  if (bulkDay.since && Math.abs(Date.now() - bulkDay.since) >= DAY) { // or the phone's clock was set back
    bulkDay = nextDay(bulkDay)
    if (online()) askLimits(sock) // WhatsApp's own number of new chats may be new too
  }
  const perDay = Math.min(AUTO.known.most, pace.auto || isSlow() ? bulkDay.limit : Infinity, pace.auto ? Infinity : pace.perDay)
  return { gap: pace.auto ? AUTO.gap : pace.gap, perDay }
}
// How many more can go today: to people who wrote before, and to new people
function leftNow() {
  const { perDay } = paceNow()
  const all = Math.max(0, (pace.auto ? AUTO.known.most : perDay) - bulkDay.count)
  return {
    known: pace.auto ? Math.min(all, Math.max(0, perDay - (bulkDay.count - bulkDay.fresh))) : all,
    fresh: isSlow() ? 0 : Math.min(all, quotaLeft, Math.max(0, bulkDay.freshLimit - bulkDay.fresh))
  }
}
const bulkLeftToday = () => leftNow().known

// The first moment from `time` on that is not at night
function daytime(time) {
  const d = new Date(time)
  const minute = d.getHours() * 60 + d.getMinutes()
  if (!QUIET || (minute >= QUIET.to && minute < QUIET.from)) return time
  if (minute >= QUIET.from) d.setDate(d.getDate() + 1)
  return d.setHours(0, QUIET.to, 0, 0)
}
const isNight = () => daytime(Date.now()) > Date.now()

// The next person who can still get it today: first someone who wrote to him, also if that was a minute ago, then new people
function nextRow(b) {
  const left = leftNow()
  const waiting = b.rows.filter(r => r.status === 'waiting')
  return waiting.find(r => optOuts.has(r.phone) || (left.known > 0 && known.has(r.phone))) || (left.fresh > 0 ? waiting.find(r => !known.has(r.phone)) : undefined)
}

// Before the first message: which of these numbers are on WhatsApp? Those that aren't are out, and take no time or limit.
async function checkNumbers(rows) {
  const group = rows[0].alone ? rows.slice(0, 1) : rows.filter(r => !r.alone).slice(0, CHECK_AT_ONCE)
  checkedAt = Date.now()
  try {
    const found = await sock.onWhatsApp(...group.map(r => r.phone))
    if (!found) throw new Error('WhatsApp did not answer')
    const jids = new Map(found.filter(f => f.exists).map(f => [userOf(f.jid), f.jid]))
    // WhatsApp writes some numbers in another way (Brazil, Mexico). Which one that was is only sure when asked about alone.
    const renamed = [...jids.keys()].some(phone => !group.some(r => r.phone === phone))
    for (const r of group) {
      const jid = jids.get(r.phone) || (group.length === 1 && found.find(f => f.exists)?.jid)
      if (jid) r.jid = jid
      else if (renamed) r.alone = true
      else Object.assign(r, { status: 'invalid', error: 'Not on WhatsApp' })
    }
    bulkFails = 0
  } catch (e) { onFailure(e) }
}

// Something went wrong before or while sending. Returns the reason to show.
function onFailure(e) {
  const reason = shortError(e)
  if (reason.includes('rate-overlimit')) {
    bulkDay.trouble = true
    pauseBulk('WhatsApp is slowing this number down. Wait until tomorrow, then tap Resume.')
  } else if (!offline(e) && ++bulkFails >= BULK_FAILS_IN_A_ROW) pauseBulk(`${BULK_FAILS_IN_A_ROW} tries in a row failed: ${reason}`)
  return reason
}
// The connection was gone, so nothing went out. It carries on when it is back.
const offline = (e) => e?.output?.statusCode === DisconnectReason.connectionClosed

// Another number starts from the beginning: WhatsApp doesn't know it for sending much yet
function setAccount(me) {
  if (bulkDay.me && bulkDay.me !== me) {
    otherDays[bulkDay.me] = bulkDay
    bulkDay = otherDays[me] || newDay(AUTO.known.first, AUTO.fresh.first, me)
    delete otherDays[me]
    known.clear()
    lockUntil = 0
    lockWhy = null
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
  const { rows, media } = readBulk(body)
  if (!rows.length) throw httpError(400, 'Nobody to send to')
  rememberSent()
  bulk = { id: randomBytes(5).toString('hex'), createdAt: Date.now(), status: 'running', error: null, media, preview: readPreview(body.preview), rows }
  bulkFails = 0
  saveBulk()
}

function publicBulk() {
  if (!bulk) return null
  const count = (...s) => bulk.rows.filter(r => s.includes(r.status)).length
  const next = bulk.rows.find(r => r.status === 'sending') || nextRow(bulk)
  const latest = bulk.rows.filter(r => !['waiting', 'sending', 'invalid'].includes(r.status)).sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-6)
  const checking = bulk.rows.filter(r => r.status === 'waiting' && !r.jid).length
  const night = isNight()
  const proof = next || night ? null : proofNeeded(bulk)
  const onlyNew = !bulk.rows.some(r => r.status === 'waiting' && known.has(r.phone))
  const limitEnds = !next && count('waiting') && bulkDay.since ? Math.max(bulkDay.since + DAY, onlyNew ? bulkDay.slowUntil : 0) : 0
  return {
    id: bulk.id, createdAt: bulk.createdAt, status: bulk.status, error: bulk.error, total: bulk.rows.length,
    text: bulk.rows[0].text.slice(0, 200), media: bulk.media && { kind: bulk.media.kind, name: bulk.media.name }, delivered: bulk.rows.filter(r => r.ack === 'delivered').length, read: bulk.rows.filter(r => r.ack === 'read').length,
    recent: [...latest, ...(next && !checking ? [next] : [])].map(({ phone, status }) => ({ phone, status })),
    sent: count('sent'), failed: count('failed'), invalid: count('invalid'), checking, left: count('waiting', 'sending'), leftFresh: bulk.rows.filter(r => r.status === 'waiting' && !known.has(r.phone)).length,
    leftToday: checking || ((next || proof) && !night) ? 1 : 0, // 1: the phone has to stay awake
    proof, night,
    resumesAt: !checking && count('waiting') && (night || limitEnds) ? daytime(Math.max(Date.now(), limitEnds)) : null, // it is night, or today's limit is used up
    problems: bulk.rows.filter(r => r.error).slice(0, 100).map(({ phone, error }) => ({ phone, error }))
  }
}

async function sendBulkRow(r, { media, preview }) {
  if (optOuts.has(r.phone) || optOuts.has(userOf(r.jid))) return Object.assign(r, { status: 'skipped', at: Date.now(), error: 'Asked for no more messages' })
  Object.assign(r, { status: 'sending', at: Date.now() })
  bulkLastAt = Date.now()
  waitFactor = newWait()
  const isFresh = !known.has(r.phone)
  await saveBulk() // on disk before it is sent, so a restart never sends it again
  try {
    bulkDay.since ||= Date.now()
    bulkDay.count++
    if (isFresh) { bulkDay.fresh++; quotaLeft-- }
    const sent = await sock.sendMessage(r.jid, contentOf(r.text, media, preview))
    Object.assign(r, { status: 'sent', error: null, id: sent?.key?.id, at: Date.now() })
  } catch (e) {
    const reason = onFailure(e)
    // Nothing was sent if WhatsApp refused it or the connection was gone, so that person keeps their turn
    if (reason.includes('rate-overlimit') || offline(e)) Object.assign(r, { status: 'waiting', at: null })
    else Object.assign(r, { status: 'failed', error: reason })
  }
}

let bulkBusy = false
async function bulkTick() {
  const b = bulk
  if (bulkBusy || b?.status !== 'running' || !online()) return
  if (lockUntil > Date.now()) return pauseBulk(lockText())
  const unchecked = b.rows.filter(r => r.status === 'waiting' && !r.jid)
  const passed = (since) => Math.abs(Date.now() - since) // the phone's clock can be set back
  if (unchecked.length ? passed(checkedAt) < CHECK_GAP : passed(bulkLastAt) < paceNow().gap * 1000 * waitFactor) return
  if (!unchecked.length && isNight()) return
  if (b.rows.some(r => r.status === 'waiting' && known.has(r.phone))) growLimit()
  if (!unchecked.length && b.rows.some(x => x.status === 'waiting') && !nextRow(b)) { // today's limit
    bulkDay.since ||= Date.now()
    return
  }
  bulkBusy = true
  try {
    if (unchecked.length) await checkNumbers(unchecked)
    const warning = !unchecked.length && warningSign(b)
    if (warning) {
      bulkDay.trouble = true
      return pauseBulk(warning)
    }
    const r = !unchecked.length && nextRow(b)
    if (r) await sendBulkRow(r, b)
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
    if (!r.ack && bulkDay.since && r.at >= bulkDay.since) bulkDay.delivered++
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
async function onHistory({ contacts: list, chats = [], messages }) {
  addContacts(list)
  // Not the notices WhatsApp puts in a chat itself (messageStubType). A contact token means WhatsApp doesn't see it as a new chat.
  const wrote = [...(messages || []).filter(m => m.key && !m.key.fromMe && !m.messageStubType).map(m => [m.key.remoteJid, m.messageTimestamp]), ...chats.filter(c => c.tcToken?.length).map(c => [c.id, c.conversationTimestamp])]
  await addKnown(wrote, new Map(chats.map(c => [c.id, c.pnJid])))
}

// wrote: [chat, when in seconds]. numbers: hidden id -> number, where WhatsApp gave it beside the chat
async function addKnown(wrote, numbers = new Map()) {
  const last = new Map()
  for (const [jid, at] of wrote) last.set(jid, Math.max(last.get(jid) || 0, Number(at) || 0))
  for (const [jid, at] of last) {
    try { const phone = await senderOf({ remoteJid: jid, remoteJidAlt: numbers.get(jid) }); if (phone) known.set(phone, Math.max(known.get(phone) || 0, at)) } catch (e) { console.error('history', e?.message) }
  }
  await saveBulk().catch(() => {}) // saver() has said why
}

// The history comes only once, right after the login. For an account that is logged in already, the contact tokens saved
// with the login also tell whose chat is not a new one.
async function readTokens(keys) {
  if (tokensRead === loginId) return
  tokensRead = loginId
  try {
    const { __index: index } = await keys.get('tctoken', ['__index'])
    const jids = JSON.parse(Buffer.from(index?.token || '[]').toString())
    const wrote = []
    for (let i = 0; i < jids.length; i += 100) { // each is a file: not thousands open at once
      const tokens = await keys.get('tctoken', jids.slice(i, i + 100))
      wrote.push(...Object.keys(tokens).filter(jid => tokens[jid]?.token?.length).map(jid => [jid, tokens[jid].timestamp]))
    }
    await addKnown(wrote)
  } catch (e) { console.error('contact tokens', e?.message) }
}

// Does this whole message mean "no more messages"? Only then: "stop by the shop" and "message kar do" are not. It lasts for
// good, so a message that could mean something else doesn't count. No \p{...} here: the phone's Node can't read it.
const WORDS = '(?:messages?|msgs?|sms|texts?)'
const STOP = [
  `(?:stop|unsubscribe)(?: it| this| these| me)?(?: (?:sending|messaging|texting|contacting))?(?: me)?(?: ${WORDS})?(?: to me)?`,
  `(?:do not|dont) (?:send|message|msg|text|contact)(?: me)?(?: any)?(?: more)?(?: ${WORDS})?(?: again| anymore| any more)?`,
  `no more ${WORDS}`, 'remove me(?: from (?:the|this|your) list)?',
  `(?:(?:mujhe|mujhay|ye|yeh|${WORDS}) )*(?:(?:bhejna|bhejne|karna) )?band (?:karo|kro|karen|karein|kren|krein|kar do|kardo|krdo|kar den|kar dein|karden|kardein)`,
  `(?:(?:mujhe|mujhay|ye|yeh|${WORDS}) )*(?:mat|na|nahi) (?:bhejo|bhejen|bhejein|bhejain)`,
  `(?:(?:mujhe|mujhay) )?${WORDS} (?:mat|na|nahi) (?:karo|kro|karen|karein|kren|krein)`,
  '(?:(?:مجھے|یہ|میسج|میسجز|پیغام|پیغامات) )*(?:(?:بھیجنا|بھیجنے|کرنا) )?بند (?:کرو|کریں|کردو|کر دو|کردیں|کر دیں)',
  '(?:(?:مجھے|یہ|میسج|میسجز|پیغام|پیغامات) )*(?:مت|نہ) (?:بھیجو|بھیجیں)', '(?:مجھے )?(?:میسج|میسجز|پیغام) (?:مت|نہ) (?:کرو|کریں)',
  'سٹاپ|اسٹاپ'
].map(s => new RegExp(`^(?:${s})$`))
const POLITE = /(^| )(?:please|plz|pls|kindly|ok|sir|bhai|yar|yaar|janab|پلیز|بھائی|براہ مہربانی|برائے مہربانی)(?= |$)/g
function meansStop(text) {
  const words = text.slice(0, 200).toLowerCase().replace(/['’]/g, '').replace(/ي/g, 'ی').replace(/ك/g, 'ک')
    .replace(/[\u060c\u061b\u061f\u06d4\u0640\u064b-\u0652]|[^a-z0-9\u0600-\u06ff]+/g, ' ').replace(POLITE, ' ').replace(/ +/g, ' ').trim()
  return STOP.some(s => s.test(words))
}

// Someone answers just "STOP" in their own chat: they get no more bulk messages. Anyone else who writes is someone he talks to.
async function onIncoming({ messages }) {
  for (const { key, message: outer } of messages || []) {
    if (!key || key.fromMe) continue
    const message = outer?.ephemeralMessage?.message || outer // a chat with disappearing messages
    const text = message?.conversation || message?.extendedTextMessage?.text || ''
    const stop = meansStop(text)
    try {
      const phone = await senderOf(key)
      if (!phone) continue
      const isNew = !(stop ? optOuts : known).has(phone)
      if (!stop) known.set(phone, Math.floor(Date.now() / 1000))
      if (!isNew) continue
      if (stop) {
        optOuts.add(phone)
        if (bulk?.rows.some(r => r.phone === phone && r.status === 'sent')) bulkDay.stops++
      }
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
    pace: { ...paceNow(), auto: pace.auto, chosen: pace.perDay, slowUntil: isSlow() ? bulkDay.slowUntil : null, step: AUTO.known.least, most: AUTO.known.most, freshPerDay: bulkDay.freshLimit, freshMost: AUTO.fresh.most, quiet: QUIET?.text, leftFresh: Math.min(leftNow().fresh, 1e6), gaps: GAPS, perDays: PER_DAY, leftToday: bulkLeftToday() },
    stopped: optOuts.size,
    notes: notes.slice(-3),
    bulk: publicBulk()
  }
}

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  if (d.length === 11 && d.startsWith('03')) d = '92' + d.slice(1) // Pakistani local format 03xx
  d = d.replace(/^920(?=3\d{9}$)/, '92') // +92 (0)300
  if (d.length < 10 || d.length > 15 || d.startsWith('0')) throw httpError(400, 'Enter the full number with country code, like 923001234567')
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
    if (text && media?.kind === 'voice') throw httpError(400, VOICE_ALONE)
    try { await sock.sendMessage(wa.me, contentOf(text, media, readPreview(body.preview))) } catch (e) { throw httpError(502, 'WhatsApp did not take it: ' + shortError(e)) }
    return sendJson(res, 200, { ok: true })
  }

  if (req.method === 'POST' && path === '/api/bulk/check') {
    const { rows, bad, duplicates, optedOut, sentBefore, media } = readBulk(await readJson(req))
    return sendJson(res, 200, {
      total: rows.length, badCount: bad.length, bad: bad.slice(0, 50), duplicates, optedOut, sentBefore,
      sample: rows.slice(0, 3).map(({ phone, text }) => ({ phone, text })),
      fresh: rows.filter(r => !known.has(r.phone)).length,
      link: !media && rows.length ? firstLink(rows[0].text) : null // photos and files show no card under a link
    })
  }

  if (req.method === 'POST' && path === '/api/preview') {
    const { link } = await readJson(req)
    return sendJson(res, 200, await previewOf(String(link || '')))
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
  '/voice.js': ['voice.js', 'text/javascript; charset=utf-8'],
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
