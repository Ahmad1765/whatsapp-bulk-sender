// Bulk sender: the phone's screens. Talks to server.js; polls its state every 2 seconds.

import { record, isVoice, voiceFacts } from './voice.js'

const $app = document.getElementById('app')
const $toast = document.getElementById('toast')

let key = new URLSearchParams(location.search).get('key') || ''
try {
  if (key) {
    localStorage.setItem('sender-key', key)
    // Saved now, so it comes out of the address bar: it isn't shown, copied or screenshotted by accident
    history.replaceState(null, '', location.pathname + location.hash)
  } else key = localStorage.getItem('sender-key') || ''
} catch { /* storage blocked, keep the key from the URL */ }

// Before Chrome 84, `gap` did nothing between things in a row: styles.css then uses margins
const probe = document.createElement('div')
probe.style.cssText = 'position:absolute;display:flex;flex-direction:column;row-gap:1px'
probe.innerHTML = '<i></i><i></i>'
document.body.append(probe)
document.documentElement.classList.toggle('no-gap', probe.scrollHeight !== 1)
probe.remove()

const phoneApp = window.Android // set only inside the Android app
const SHOW = 200 // rows drawn at once; search finds the rest
let S = null
let lastSig = ''
let lastRoute = ''
let people = [] // the phone's contacts: { phone, name, stopped }
let peopleRev = null
let results = new Map() // phone -> how the last send went for them
let resultsSig = ''
const blankDraft = () => ({ message: '', link: '', media: null, who: 'some', picked: new Set(), csv: '', csvName: '', agreed: false, again: false, check: null, card: null })
let draft = blankDraft()
const ui = { phone: '', search: '', filter: 'all', armed: '', busy: '', rec: null }

// ---------- helpers ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const I = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  people: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7"/><path d="M18 14.2c2.1.6 3.5 2.6 3.5 5.8"/>',
  settings: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  phone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.5"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  back: '<path d="M15 18l-6-6 6-6"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  chev: '<path d="M9 6l6 6-6 6"/>',
  next: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  qr: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2M20 14v2M14 20h2M18 18h2v2"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  retry: '<path d="M4 12a8 8 0 1 0 2.5-5.8"/><path d="M4 4v4.5h4.5"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  block: '<circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
  logout: '<path d="M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5"/><path d="M15 8l4 4-4 4M19 12H9"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  import: '<path d="M12 15V3M7 8l5-5 5 5"/><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-8 9"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5v5l4.5-2.5z"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>'
}
const icon = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true">${I[n]}</svg>`
const fmtNum = (n) => Number(n || 0).toLocaleString('en-US')
const count = (n, one, many) => `${fmtNum(n)} ${n === 1 ? one : many}`
const nPeople = (n) => count(n, 'person', 'people')
const fmtPhone = (jid) => {
  const d = String(jid || '').split('@')[0].split(':')[0]
  return d ? '+' + d.replace(/^(\d{2})(\d{3})(\d+)$/, '$1 $2 $3') : ''
}
const fmtSize = (n) => n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`
const fmtTime = (t) => {
  const d = new Date(t)
  const day = (n) => { const x = new Date(); x.setDate(x.getDate() + n); return x.toDateString() }
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const date = d.toDateString() === day(0) ? 'Today' : d.toDateString() === day(-1) ? 'Yesterday' : d.toLocaleDateString([], { day: 'numeric', month: 'short' })
  return `${date}, ${time}`
}
const fmtWhen = (t) => new Date(t).toLocaleString([], { weekday: 'long', hour: 'numeric', minute: '2-digit', ...(t - Date.now() > 6 * 864e5 && { day: 'numeric', month: 'long' }) })
const fmtDay = (t) => new Date(t).toLocaleDateString([], { day: 'numeric', month: 'long' })
const fmtClock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
const textOf = (file) => new Response(file).text() // File.text() came with Chrome 76
const duration = (seconds) => {
  const min = Math.max(1, Math.round(seconds / 60))
  return min < 90 ? `${min} min` : `${Math.round(min / 60)} hours`
}
const waits = (gap) => `${Math.round(gap * 5 / 6)} to ${Math.round(gap * 7 / 6)} seconds` // as newWait() in server.js
// How long n messages take if it goes well, when `fresh` of them go to people who never wrote to him. The daily limit for
// everyone is `most`. While it goes slowly (after a restriction) it grows by p.step a day, and new people wait.
function takes(n, fresh) {
  const p = S.pace
  const most = p.auto ? p.most : p.chosen
  const slow = p.slowUntil ? Math.ceil((p.slowUntil - Date.now()) / 864e5) : 0
  const days = (left, today, limit, grow) => { let d = left > 0 ? 1 : 0; for (left -= today; left > 0; left -= limit) { d++; limit = grow(limit, d) } return d }
  const d = Math.max(
    slow ? days(n, p.leftToday, p.perDay, (x, day) => day < slow ? Math.min(most, x + p.step) : most) : days(n, most - (p.perDay - p.leftToday), most, (x) => x),
    fresh ? slow + days(fresh, p.leftFresh, p.freshPerDay, (x) => Math.min(p.freshMost, x + 10)) : 0
  )
  return d <= 1 ? duration(n * p.gap) : `${fmtNum(d)} days${p.auto ? ' if it goes well' : ''}`
}

const nameOf = (phone) => people.find((p) => p.phone === phone)?.name || fmtPhone(phone)
const linked = () => S.wa.connection === 'open'
// Logged in, or logged in before and coming back by itself
const inside = () => linked() || S.wa.connection === 'reconnecting' || (S.wa.connection === 'starting' && !S.wa.linking && !S.wa.finishing)
const doneToday = () => S.bulk?.status === 'running' && linked() && !!S.bulk.resumesAt && !S.bulk.proof
const sending = () => ['running', 'paused'].includes(S.bulk?.status)
const reachable = () => people.filter((p) => !p.stopped)
const chosen = () => draft.who === 'all' ? reachable().map((p) => p.phone) : draft.who === 'some' ? [...draft.picked] : []

function toast(msg) {
  $toast.textContent = msg
  $toast.hidden = false
  clearTimeout(toast.t)
  toast.t = setTimeout(() => { $toast.hidden = true }, 3500)
}

let changes = 0 // goes up around each change, so an older answer can't put an old screen back
async function api(path, body, headers = { 'content-type': 'application/json' }) {
  if (body === undefined) return ask(path, body, headers)
  changes++
  try { return await ask(path, body, headers) } finally { changes++ }
}

async function ask(path, body, headers) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-key': key, ...headers },
    body: body === undefined || body instanceof Blob ? body : JSON.stringify(body)
  })
  let data = {}
  try { data = await res.json() } catch { /* not JSON */ }
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong'), { status: res.status })
  return data
}

// ---------- pieces ----------

const nav = (active) => `<nav class="nav" aria-label="Main">${[['home', 'Home', 'home'], ['contacts', 'Contacts', 'people'], ['settings', 'Settings', 'settings']]
  .map(([r, label, ic]) => `<a href="#${r}" ${active === r ? 'aria-current="page"' : ''}><span class="pill">${icon(ic)}</span>${label}</a>`).join('')}</nav>`
const bar = (title, to, close = false) => `<header class="bar"><a class="iconbtn" href="#${to}" aria-label="${close ? 'Close' : 'Back'}">${icon(close ? 'close' : 'back')}</a><h1 class="h-sub">${title}</h1></header>`
const field = (id, label, input, hint = '') => `<div class="field"><label for="${id}">${label}</label>${input}${hint && `<span class="hint">${hint}</span>`}</div>`
const segments = (name, label, options, value) => `<div class="segments" role="group" aria-label="${label}" style="--n: ${options.length}">${options
  .map(([v, text]) => `<button type="button" data-act="set" data-name="${name}" data-value="${v}" aria-pressed="${String(v) === String(value)}">${text}</button>`).join('')}</div>`
const searchBox = () => `<div class="search">${icon('search')}<input id="search" type="search" placeholder="Search name or number" aria-label="Search name or number" autocomplete="off" value="${esc(ui.search)}"></div>`

// How a send went: read, delivered, sent but no sign of it on their phone yet, and not sent
function parts(b) {
  const got = b.read + b.delivered
  return [
    { k: 'read', label: 'Read', sub: 'Opened the chat', n: b.read },
    { k: 'delivered', label: 'Delivered', sub: 'On their phone, not opened yet', n: b.delivered },
    { k: 'sent', label: 'Sent', sub: 'Not on their phone yet', n: b.sent - got },
    { k: 'missed', label: 'Not sent', sub: 'See why below', n: b.total - b.sent - b.left }
  ]
}
const splitBar = (b) => `<div class="split" aria-hidden="true">${parts(b).filter((p) => p.n).map((p) => `<span class="${p.k}" style="flex: ${p.n}"></span>`).join('')}${b.left ? `<span class="todo" style="flex: ${b.left}"></span>` : ''}</div>`
const mediaWord = (m) => ({ image: 'Photo', video: 'Video', voice: 'Voice note', file: m.name }[m.kind])
const bulkTitle = (b) => esc(b.text.split('\n')[0] || mediaWord(b.media))

// ---------- logging in ----------

function viewLogin() {
  const w = S.wa
  const code = String(w.pairingCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase()
  const steps = (last) => `<section class="card">
    <span class="you-label">${icon('phone')}You do this in WhatsApp</span>
    <ol class="steps"><li><span>Tap the three dots, then <b>Linked devices</b></span></li><li><span>Tap <b>Link a device</b></span></li>${last.map((x) => `<li><span>${x}</span></li>`).join('')}</ol>
  </section>`
  const head = (title, text) => `<header class="top"><div><h1>${title}</h1><p class="muted">${text}</p></div></header>`
  if (code) {
    return `${head('Link with a code', `Type this code into WhatsApp on the phone with <span style="white-space: nowrap">${esc(fmtPhone(w.phone))}</span>.`)}
    <main class="stack">
      <section class="card">
        <div class="code" role="img" aria-label="Code ${esc(code.split('').join(' '))}">${code.split('').map((c, i) => `${i === 4 ? '<span class="dash"></span>' : ''}<span>${esc(c)}</span>`).join('')}</div>
        <span class="spread"><span class="state failed"><span class="dot"></span>Waiting for WhatsApp</span><button type="button" class="btn-text" data-act="get-code">${icon('retry')}New code</button></span>
      </section>
      ${steps(['At the bottom, tap <b>Link with phone number instead</b>', 'Type the code above'])}
      <p class="muted small">You can leave this app to type it. The code works for 10 minutes.</p>
    </main>
    <div class="actions">
      <button type="button" class="btn" data-act="copy-code" data-code="${esc(code)}">${icon('copy')}${phoneApp ? 'Copy code and open WhatsApp' : 'Copy code'}</button>
      <button type="button" class="btn-text center" data-act="get-qr">${icon('qr')}Show a QR code instead</button>
    </div>`
  }
  if (w.qr) {
    return `${head('Scan to log in', 'Scan this with the phone that has the WhatsApp account.')}
    <main class="stack"><section class="card"><img class="qr" src="${esc(w.qr)}" alt="QR code to log in"></section>${steps(['Point the phone at the QR code above'])}</main>
    <div class="actions"><button type="button" class="btn-2" data-act="use-number">${icon('phone')}Use a number instead</button></div>`
  }
  if (w.finishing) {
    return `${head('Code accepted', 'Finishing the login. Keep this open for a moment.')}<main class="stack"><section class="card" role="status"><span class="state sending"><span class="dot"></span>Connecting to WhatsApp</span></section></main>`
  }
  const wait = ui.busy || w.connection === 'starting'
  return `${head('Log in to WhatsApp', 'Any account works. Your messages are sent from it.')}
  <main class="stack">
    ${w.error ? `<section class="card task" role="alert">${icon('info')}<span class="grow">${esc(w.error)}</span></section>` : ''}
    <section class="card">${field('phone', 'WhatsApp number', `<input id="phone" type="tel" inputmode="numeric" autocomplete="off" placeholder="923001234567" value="${esc(ui.phone || w.phone || '')}">`, 'With the country code. 0300… also works for Pakistan.')}</section>
  </main>
  <div class="actions">
    <button type="button" class="btn" data-act="get-code" ${wait ? 'disabled' : ''}>${icon('phone')}${wait ? 'Connecting' : 'Get code'}</button>
    <button type="button" class="btn-text center" data-act="get-qr" ${wait ? 'disabled' : ''}>${icon('qr')}${phoneApp ? 'Account on another phone? Show a QR code' : 'Show a QR code instead'}</button>
  </div>`
}

// ---------- home ----------

function viewHome() {
  const b = S.bulk
  const missed = b && parts(b)[3].n
  return `
  <header class="top">
    <div><span class="sub">${esc(new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }))}</span><h1>Home</h1></div>
    <a class="status ${linked() ? 'ok' : 'off'}" href="#settings"><span class="dot"></span>${linked() ? 'WhatsApp linked' : 'Reconnecting'}</a>
  </header>
  <main class="stack">
    ${!people.length ? `<a class="card task" href="#import">${icon('people')}<span class="grow"><b>Load your contacts</b><span class="you">So you can choose who gets your messages</span></span>${icon('chev')}</a>` : ''}
    ${b ? `<a class="card" href="#${sending() ? 'sending' : 'results'}">
      <span class="spread muted small"><span>${sending() ? (b.status === 'paused' ? 'Paused' : doneToday() ? (b.night ? 'Stopped for the night' : 'Done for today') : 'Sending now') : 'Last send'} · ${esc(fmtTime(b.createdAt))}</span>${icon('chev')}</span>
      <b>${bulkTitle(b)}</b>
      ${splitBar(b)}
      <span class="nums">${(sending()
        ? [['read', 'sent', b.sent], ['todo', 'left', b.left], ['missed', 'not sent', missed]]
        : [['read', 'read', b.read], ['delivered', 'delivered', b.delivered], ['missed', 'not sent', missed]])
        .map(([k, label, n]) => `<span><b class="${k === 'missed' && n ? 'you' : ''}">${fmtNum(n)}</b><small><i class="key ${k}"></i>${label}</small></span>`).join('')}</span>
    </a>` : ''}
    ${S.lockUntil && b?.status !== 'paused' ? `<section class="card task">${icon('info')}<span class="grow"><b>WhatsApp has restricted this number</b><span class="you">No new chats until ${esc(new Date(S.lockUntil).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }))}. Send nothing until then.</span></span></section>` : ''}
    ${b?.status === 'paused' ? `<a class="card task" href="#sending">${icon('pause')}<span class="grow"><b>Sending is paused</b><span class="you">${esc(b.error || 'Tap to carry on')}</span></span>${icon('chev')}</a>` : ''}
    ${!b && people.length ? `<section class="card row-card">${icon('send')}<span class="grow"><b>Send your first message</b><span class="muted small">Text, a photo, a video, a voice note, a file or a link. Each person gets it in their own chat, from your number. Nobody sees who else got it.</span></span></section>` : ''}
    ${people.length ? `<a class="card row-card" href="#contacts">${icon('people')}<span class="grow"><b>${count(reachable().length, 'contact', 'contacts')}</b><span class="muted small">Left today: ${S.pace.auto ? `${fmtNum(S.pace.leftToday)} to people who wrote to you, ${fmtNum(S.pace.leftFresh)} to new people` : `${fmtNum(S.pace.leftToday)} messages`}</span></span>${icon('chev', 'muted')}</a>` : ''}
  </main>
  <div class="actions over-nav">${sending() ? `<a class="btn" href="#sending">${icon('send')}See progress</a>` : `<a class="btn" href="#new">${icon('plus')}New message</a>`}</div>
  ${nav('home')}`
}

// ---------- new message ----------

function mediaPreview(m, controls) {
  if (m.kind === 'image') return `<img src="${esc(m.preview)}" alt="Your photo">`
  if (m.kind === 'video') return `<video src="${esc(m.preview)}#t=0.1" ${controls ? 'controls' : ''} muted playsinline preload="metadata" aria-label="Your video"></video>`
  if (m.kind === 'voice') return `<audio src="${esc(m.preview)}" controls aria-label="Your voice note"></audio>`
  return `<span class="filebox">${icon('file')}<span class="grow"><b>${esc(m.name)}</b><span class="muted small">${fmtSize(m.size)}</span></span></span>`
}

function viewNew() {
  const m = draft.media
  const n = chosen().length
  const uploading = ui.busy === 'media'
  const voice = m?.kind === 'voice'
  const who = draft.who === 'all'
    ? `<span class="hint">${people.length ? `${nPeople(n)}, each in their own chat` : 'No contacts loaded yet'}</span>`
    : draft.who === 'some'
      ? `<a class="pickrow" href="#pick">${icon('people')}<span class="grow">${n ? `${nPeople(n)} chosen` : 'Nobody chosen yet'}</span><b>${n ? 'Change' : 'Choose'}</b></a>`
      : `<label class="pickrow" for="csv">${icon('file')}<span class="grow">${draft.csvName ? esc(draft.csvName) : 'No file yet'}</span><b>${draft.csvName ? 'Change' : 'Choose'}</b></label>
        <input id="csv" type="file" accept=".csv,.txt,text/csv,text/plain" class="sr">
        <span class="hint">First column: number. Second column: that person's own message, or empty for the message above.</span>`
  return `${bar('New message', 'home', true)}
  <main class="stack">
    ${m ? `<div class="media">${mediaPreview(m, true)}<span class="spread"><span class="muted small">${m.kind === 'file' ? 'Sent as a file' : `${mediaWord(m)}, ${fmtSize(m.size)}`}</span><button type="button" class="btn-text btn-danger" data-act="drop-media">${icon('trash')}Remove</button></span></div>`
      : ui.rec ? `<div class="picker"><span class="state sending wide" role="status"><span class="dot"></span>Recording <span id="clock">${fmtClock((Date.now() - ui.rec.since) / 1000)}</span></span><button type="button" class="btn-2" data-act="rec-stop">${icon('stop')}Stop</button><button type="button" class="btn-2" data-act="rec-cancel">${icon('trash')}Cancel</button></div>`
      : `<div class="picker">${uploading ? '<span class="muted" role="status">Adding it</span>' : `
        <label class="btn-2" for="visual">${icon('image')}Photo or video</label><label class="btn-2" for="document">${icon('file')}File</label><button type="button" class="btn-2 wide" data-act="rec">${icon('mic')}Voice note</button>`}</div>`}
    <input id="visual" type="file" accept="image/*,video/*" class="sr">
    <input id="document" type="file" class="sr">
    ${voice ? '<p class="muted small">A voice note goes on its own: WhatsApp has none with text or a link.</p>' : `${field('message', 'Message', `<textarea id="message" rows="4" maxlength="4000" dir="auto">${esc(draft.message)}</textarea>`, 'Tell people they can reply STOP. Anyone who does, also in Urdu, is left out from then on.')}
    ${field('link', 'Link <span class="muted">(optional)</span>', `<input id="link" type="url" inputmode="url" autocapitalize="none" autocomplete="off" placeholder="https://yourshop.pk" value="${esc(draft.link)}">`)}`}
    <div class="field"><b class="small">Send to</b>${segments('who', 'Send to', [['some', 'Choose'], ['all', 'Everyone'], ['csv', 'CSV file']], draft.who)}${who}</div>
  </main>
  <div class="actions"><button type="button" class="btn" data-act="check" ${ui.busy || ui.rec ? 'disabled' : ''}>Review before sending${icon('next')}</button></div>`
}

// ---------- people ----------

const initials = (name) => name.replace(/[^\p{L}\p{N} ]/gu, '').split(' ').filter(Boolean).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase() || '#'

function matches() {
  const q = ui.search.trim().toLowerCase()
  const digits = q.replace(/\D/g, '').replace(/^0/, '')
  const picking = route() === 'pick'
  return people.filter((p) => (!q || p.name.toLowerCase().includes(q) || (digits && p.phone.includes(digits))) &&
    (picking || ui.filter === 'all' || (ui.filter === 'got' ? results.get(p.phone) === 'sent' : ui.filter === 'missed' ? MISSED[results.get(p.phone)] : p.stopped)))
}
const MISSED = { failed: 'Failed', invalid: 'Not on WhatsApp', unsure: 'Not sure', skipped: 'Left out' }

function peopleList() {
  const picking = route() === 'pick'
  const found = matches()
  if (!people.length) return `<p class="muted small empty">No contacts yet. ${picking ? '<a href="#import">Load them</a>' : 'Tap Import.'}</p>`
  if (!found.length) return '<p class="muted small empty">Nobody here</p>'
  return found.slice(0, SHOW).map((p) => {
    const r = results.get(p.phone)
    const tag = p.stopped ? '<span class="state">Replied STOP</span>'
      : picking ? '' : r === 'sent' ? '<span class="state sent"><span class="dot"></span>Sent</span>'
        : MISSED[r] ? `<span class="state failed"><span class="dot"></span>${MISSED[r]}</span>` : ''
    const inner = `<span class="avatar" aria-hidden="true">${esc(initials(p.name))}</span><span class="grow"><span dir="auto">${esc(p.name)}</span><span class="mono muted">${esc(fmtPhone(p.phone))}</span></span>${tag}`
    return picking
      ? `<label>${inner}<input type="checkbox" data-phone="${esc(p.phone)}" ${draft.picked.has(p.phone) ? 'checked' : ''} ${p.stopped ? 'disabled' : ''}></label>`
      : `<div>${inner}</div>`
  }).join('') + (found.length > SHOW ? `<p class="muted small empty">${fmtNum(found.length - SHOW)} more. Search to find them.</p>` : '')
}

const pickable = () => matches().filter((p) => !p.stopped)
const allPicked = () => pickable().length > 0 && pickable().every((p) => draft.picked.has(p.phone))

function viewPick() {
  return `${bar('Choose people', 'new')}
  <main class="stack">${searchBox()}
    <span class="spread"><span class="muted small" id="picked" role="status"></span><button type="button" class="btn-text" data-act="all" id="all"></button></span>
    <div class="card people" id="people"></div>
  </main>
  <div class="actions"><a class="btn" href="#new">${icon('check')}Done</a></div>`
}

function viewContacts() {
  const got = people.filter((p) => results.get(p.phone) === 'sent').length
  const missed = people.filter((p) => MISSED[results.get(p.phone)]).length
  const stopped = people.length - reachable().length
  const chip = (v, label, n) => v === 'all' || n || ui.filter === v ? `<button type="button" data-act="set" data-name="filter" data-value="${v}" aria-pressed="${ui.filter === v}">${label} ${fmtNum(n)}</button>` : ''
  return `<header class="top"><div><h1>Contacts</h1><span class="sub">${results.size ? 'With how the last send went' : 'A to Z'}</span></div><a class="btn-2 small" href="#import">${icon('import')}Import</a></header>
  <main class="stack">${searchBox()}
    <div class="chips" role="group" aria-label="Filter">${chip('all', 'All', people.length)}${chip('got', 'Sent', got)}${chip('missed', 'Not sent', missed)}${chip('stopped', 'Replied STOP', stopped)}</div>
    <div class="card people" id="people"></div>
  </main>${nav('contacts')}`
}

function viewImport() {
  return `${bar('Import contacts', 'contacts')}
  <main class="stack">
    <p class="muted">Nothing is sent when you import.</p>
    <section class="card"><span class="big">${fmtNum(people.length)}</span><span class="muted small">${people.length === 1 ? 'contact' : 'contacts'} loaded</span></section>
    ${phoneApp ? `<section class="card"><b>From this phone</b><p class="muted small">Loads by itself each time you open the app. Tap if you just added someone.</p><button type="button" class="btn" data-act="phone-contacts">${icon('phone')}Load phone contacts</button></section>`
      : '<section class="card"><b>From WhatsApp</b><p class="muted small">Contacts saved on the linked phone load by themselves after you log in. It can take a few minutes.</p></section>'}
    <section class="card"><b>From a file</b><p class="muted small">In another phone's Contacts app, choose Export. It makes a .vcf file.</p><label class="btn-2" for="vcf">${icon('import')}Choose contacts file</label><input id="vcf" type="file" accept=".vcf,text/vcard,text/x-vcard" class="sr"></section>
  </main>`
}

// ---------- review ----------

// What would go to his Status, or null. WhatsApp has none with files, and one person's own message is not for everybody.
function statusPost() {
  const m = draft.media
  if (!phoneApp?.postStatus || (m && !['image', 'video'].includes(m.kind))) return null
  const text = draft.who === 'csv' ? [draft.message.trim(), draft.link.trim()].filter(Boolean).join('\n\n') : draft.check.sample[0]?.text || ''
  return m || text ? { text, id: m?.id || '', type: m?.type || '' } : null
}

function viewReview() {
  const c = draft.check
  const m = draft.media
  const left = (label, n) => n ? `<div><span>${label}</span><span>${fmtNum(n)}, left out</span></div>` : ''
  const first = c.sample[0]
  const card = draft.card
  const linkCard = card ? `<span class="linkcard">${card.thumb ? `<img src="data:image/jpeg;base64,${esc(card.thumb)}" alt="">` : ''}<span class="grow"><b dir="auto">${esc(card.title)}</b>${card.description ? `<span class="muted small" dir="auto">${esc(card.description.slice(0, 120))}</span>` : ''}</span></span>` : ''
  return `${bar('Check before sending', 'new')}
  <main class="stack">
    ${first ? `<span class="muted small">${c.total === 1 ? 'They get' : 'Each person gets'} this in a private chat from you${draft.who === 'csv' ? '. This is the first one.' : ''}</span>
    <div class="chat"><span class="small">To ${esc(nameOf(first.phone))}</span>
      <div class="bubble">${m ? mediaPreview(m, true) : ''}${linkCard}${first.text ? `<p dir="auto">${esc(first.text).replace(/https?:\/\/\S+/g, (u) => `<span class="linkish">${u}</span>`)}</p>` : ''}</div>${c.link && !card ? '<span class="small">The page of this link has no preview, so people see only the link.</span>' : ''}</div>` : ''}
    <section class="card kv">
      <div><span>To</span><span>${nPeople(c.total)}</span></div>
      ${draft.again ? '' : left('Already got it', c.sentBefore)}${left('Rows with a problem', c.badCount)}${left('Duplicates', c.duplicates)}${left('Replied STOP', c.optedOut)}
      <div><span>How</span><span>One every ${waits(S.pace.gap)}, ${S.pace.auto ? 'people who wrote to you first' : `up to ${fmtNum(S.pace.perDay)} a day`}${S.pace.quiet ? `, none from ${esc(S.pace.quiet)}` : ''}</span></div>
      ${c.fresh ? `<div><span>Never wrote to you</span><span>${fmtNum(c.fresh)}, ${S.pace.slowUntil ? `not before ${fmtDay(S.pace.slowUntil)}` : `${fmtNum(S.pace.freshPerDay)} a day`}</span></div>` : ''}
      ${c.total ? `<div><span>Takes</span><span>about ${takes(c.total, c.fresh)}</span></div>` : ''}
      <div class="warn">${icon('info')}<span>${c.fresh > 50 ? `${fmtNum(c.fresh)} of these people never wrote to this number. Starting that many new chats is what gets numbers restricted, so they go slowly. Faster and safer: share wa.me/${esc(String(S.wa.me || '').split('@')[0])} where they see it, such as your shop or page. Whoever writes to you moves to the front.` : `WhatsApp doesn't allow bulk messages, and can ban ${esc(fmtPhone(S.wa.me) || 'your number')} for them.`}</span></div>
    </section>
    ${statusPost() ? `<section class="card"><button type="button" class="btn-2" data-act="status">${icon('image')}Post to my Status too</button><span class="muted small">Opens WhatsApp. Choose My status there. People you saved, who saved you too, can see it. Nobody gets a message.</span></section>` : ''}
    ${c.bad.length ? `<ul class="card list">${c.bad.map((x) => `<li><span class="grow"><span class="mono">Row ${x.row}: ${esc(x.value || 'empty')}</span><span class="err">${esc(x.why)}</span></span></li>`).join('')}</ul>` : ''}
    ${c.sentBefore ? `<label class="card row-card check"><input type="checkbox" id="again" ${draft.again ? 'checked' : ''} ${ui.busy ? 'disabled' : ''}><span class="grow">Send it again to the ${nPeople(c.sentBefore)} who already got it</span></label>` : ''}
    ${c.total ? `<label class="card row-card check"><input type="checkbox" id="agree" ${draft.agreed ? 'checked' : ''}><span class="grow">These people know me and agreed to get messages</span></label>` : ''}
  </main>
  <div class="actions">
    <button type="button" class="btn" data-act="start" ${!c.total || !draft.agreed || !linked() || ui.busy ? 'disabled' : ''}>${icon('send')}Send to ${nPeople(c.total)}</button>
    <button type="button" class="btn-2" data-act="test" ${!linked() || ui.busy ? 'disabled' : ''}>${icon('phone')}${ui.busy === 'test' ? 'Sending the test' : 'Send a test to my own number'}</button>
  </div>`
}

// ---------- sending and results ----------

function viewSending() {
  const b = S.bulk
  const running = b.status === 'running'
  const done = b.total - b.left
  const CELLS = Math.min(20, b.total)
  const at = Math.min(CELLS - 1, Math.floor(done / b.total * CELLS))
  const today = doneToday()
  const night = today && b.night
  const wait = !running ? '' : !linked() ? 'Waiting for WhatsApp to reconnect' : night ? `No messages from ${esc(S.pace.quiet || 'night to morning')}. It carries on by itself ${fmtWhen(b.resumesAt)}.` : today ? `Today's limit is reached, so it stopped. It carries on by itself ${fmtWhen(b.resumesAt)}.` : ''
  const checking = running && b.checking > 0
  const proof = running && linked() && b.proof
  const now = b.recent.findIndex((r) => r.status === 'waiting' || r.status === 'sending')
  return `<header class="top"><div><h1>${!running ? 'Paused' : night ? 'Stopped for the night' : today ? 'Done for today' : proof ? 'Waiting for results' : checking ? 'Checking numbers' : 'Sending'}</h1><span class="sub">${bulkTitle(b)}</span></div><a class="btn-text" href="#home">Hide</a></header>
  <main class="stack">
    <section class="card">
      <span class="spread"><span><span class="big">${fmtNum(done)}</span> <span class="muted">of ${fmtNum(b.total)}</span></span><span class="muted small">about ${takes(b.left, b.leftFresh)} left</span></span>
      <div class="strip" role="progressbar" aria-label="Progress" aria-valuemin="0" aria-valuemax="${b.total}" aria-valuenow="${done}" style="--n: ${CELLS}">${Array.from({ length: CELLS }, (_, i) => `<span class="${i < at ? 'sent' : i === at && running ? 'sending' : ''}"></span>`).join('')}</div>
      ${b.error ? `<span class="err">${esc(b.error)}</span>` : ''}
      ${wait ? `<span class="err">${wait}</span>` : ''}
      ${proof ? `<span class="muted small">${fmtNum(proof.arrived)} of ${fmtNum(proof.needed)} needed have arrived. When enough arrive and few people reply STOP, it carries on today with twice as many. It waits at least 10 minutes.</span>` : ''}
      ${checking ? `<span class="muted small">${count(b.checking, 'number', 'numbers')} to check first: is it on WhatsApp? Then the messages start.</span>` : ''}
      ${b.invalid ? `<span class="muted small">${b.invalid === 1 ? '1 number is' : fmtNum(b.invalid) + ' numbers are'} not on WhatsApp and left out.</span>` : ''}
    </section>
    <ul class="card list">${b.recent.map((r, i) => `<li class="${i === now && running ? 'now' : ''}"><span class="grow" dir="auto">${esc(nameOf(r.phone))}</span>${
      i === now ? `<span class="state ${running ? 'sending' : ''}">${running ? 'Next' : 'Waiting'}</span>`
        : r.status === 'sent' ? '<span class="state sent"><span class="dot"></span>Sent</span>'
          : `<span class="state failed"><span class="dot"></span>${MISSED[r.status] || 'Failed'}</span>`}</li>`).join('')}</ul>
    <p class="muted small">${phoneApp ? 'You can leave the app or turn the screen off. Keep the phone on and connected to the internet.' : 'Messages go out only while the program is running.'}</p>
  </main>
  <div class="actions">
    <button type="button" class="${running ? 'btn-2' : 'btn'}" data-act="bulk" data-do="${running ? 'pause' : 'resume'}">${icon(running ? 'pause' : 'send')}${running ? 'Pause' : 'Resume'}</button>
    <button type="button" class="btn-text btn-danger center" data-act="stop">${icon('stop')}${ui.armed === 'stop' ? 'Tap again to stop for good' : 'Stop'}</button>
  </div>`
}

function viewResults() {
  const b = S.bulk
  if (!b) return `${bar('Results', 'home')}<main class="stack"><p class="muted">Nothing sent yet.</p></main>`
  return `${bar(esc(fmtTime(b.createdAt)), 'home')}
  <main class="stack">
    <div><h2>${b.status === 'stopped' ? 'Stopped' : 'Results'}</h2><p class="muted small">${bulkTitle(b)}</p></div>
    <section class="card">
      <span><span class="big">${fmtNum(b.sent)}</span> <span class="muted small">of ${fmtNum(b.total)} sent</span></span>
      ${splitBar(b)}
      <div class="rows">${parts(b).map((p) => `<div><i class="key ${p.k}"></i><span class="grow"><b>${p.label}</b><span class="muted small">${p.k === 'missed' && !p.n ? 'Everyone was sent it' : p.sub}</span></span><b class="n">${fmtNum(p.n)}</b></div>`).join('')}
      ${b.left ? `<div><i class="key todo"></i><span class="grow"><b>Never tried</b><span class="muted small">You stopped before them</span></span><b class="n">${fmtNum(b.left)}</b></div>` : ''}</div>
    </section>
    <p class="muted small">Some people turn off read receipts, so more may have read it.</p>
    ${b.problems.length ? `<b class="small">Not sent</b><ul class="card list">${b.problems.map((p) => `<li><span class="grow"><span dir="auto">${esc(nameOf(p.phone))}</span><span class="err">${esc(p.error)}</span></span></li>`).join('')}</ul>` : ''}
  </main>
  <div class="actions">${b.failed && b.status !== 'stopped' ? `<button type="button" class="btn-2" data-act="bulk" data-do="retry">${icon('retry')}Try the ${fmtNum(b.failed)} failed again</button>` : ''}<a class="btn" href="#new">${icon('plus')}New message</a></div>`
}

// ---------- settings ----------

function viewSettings() {
  const p = S.pace
  return `<header class="top"><h1>Settings</h1></header>
  <main class="stack">
    <b class="muted small">WhatsApp</b>
    <section class="card list">
      <div><span class="status ${linked() ? 'ok' : 'off'}"><span class="dot"></span></span><span class="grow"><b>${linked() ? 'Linked' : 'Reconnecting'}</b><span class="mono muted">${esc(fmtPhone(S.wa.me || S.wa.phone))}</span></span></div>
      <button type="button" class="btn-danger" data-act="logout">${icon('logout')}${ui.armed === 'logout' ? 'Tap again to log out' : 'Log out, or switch account'}</button>
    </section>
    <b class="muted small">Sending</b>
    <section class="card">
      <div class="field"><b class="small">Speed</b>${segments('auto', 'Speed', [[true, 'Automatic'], [false, 'Set it myself']], p.auto)}</div>
      ${p.quiet ? `<p class="small">No messages from ${esc(p.quiet)}.</p>` : ''}
      ${p.slowUntil ? `<p class="small"><b>Starting slowly</b> until ${fmtDay(p.slowUntil)}, which makes a new restriction less likely: ${fmtNum(p.perDay)} a day, ${fmtNum(p.step)} more after each good, full day, and only people who wrote to you before.</p>` : p.auto ? `<p class="small">Today: up to ${fmtNum(p.perDay)} people who wrote to you before, and ${fmtNum(p.freshPerDay)} who never did. One every ${waits(p.gap)}, so about ${fmtNum(3600 / p.gap)} an hour.</p>
      <p class="muted small">When the messages arrive well, the first limit doubles during the day. The most in a day, for everyone together, is ${fmtNum(p.most)}. The one for new people grows each good day, up to ${fmtNum(p.freshMost)}. After a bad day both halve. Starting many new chats is what WhatsApp restricts, so new people go slowly.</p>` : ''}
      ${p.auto ? '' : `
      <div class="field"><b class="small">Wait between people</b>${segments('gap', 'Wait between people', p.gaps.map((g) => [g, g < 60 ? g + ' sec' : g / 60 + ' min']), p.gap)}</div>
      <div class="field"><b class="small">Most messages a day</b>${segments('perDay', 'Most messages a day', p.perDays.map((n) => [n, n]), p.chosen)}</div>
      <p class="muted small">Each wait is a new random one, now ${waits(p.gap)}. At most ${fmtNum(p.freshPerDay)} messages a day go to people who never wrote to you. Slower is safer. Faster makes it more likely that WhatsApp bans the number.</p>`}
    </section>
    ${S.notes.length ? `<b class="muted small">What WhatsApp did</b>
    <ul class="card list">${[...S.notes].reverse().map((n) => `<li><span class="grow">${esc(n.what)}<span class="muted small">${esc(fmtTime(n.at))}</span></span></li>`).join('')}</ul>` : ''}
    <section class="card row-card">${icon('block')}<span class="grow"><b>Replied STOP</b><span class="muted small">Always left out</span></span><b class="n">${fmtNum(S.stopped)}</b></section>
  </main>${nav('settings')}`
}

function viewNoKey(message, status) {
  const title = status === 429 ? 'Too many wrong tries' : "Can't reach the program"
  const help = status === 429 ? 'This protects the app from people guessing its key.' : 'Open the full link it printed when it started. It ends with ?key=…'
  return `<main class="stack" style="padding-top: 48px"><section class="card"><b>${title}</b><p class="muted small">${esc(message)}</p><p class="muted small">${help}</p></section></main>`
}

// ---------- drawing ----------

const VIEWS = { home: viewHome, new: viewNew, pick: viewPick, review: viewReview, sending: viewSending, results: viewResults, contacts: viewContacts, import: viewImport, settings: viewSettings }
const PARENT = { new: 'home', pick: 'new', review: 'new', sending: 'home', results: 'home', contacts: 'home', import: 'contacts', settings: 'home' }

// The screen to show. Some make no sense right now: a new message while one is going out, or a review of nothing.
function route() {
  if (!inside()) return 'login'
  const r = location.hash.slice(1)
  if (sending() && ['new', 'pick', 'review', 'results'].includes(r)) return 'sending'
  if (r === 'sending' && !sending()) return 'results'
  if (r === 'review' && !draft.check) return 'new'
  return VIEWS[r] ? r : 'home'
}
const go = (r) => { if (location.hash === '#' + r) render(true); else location.hash = r }

// The phone's Back button, called by the Android app: true if there was a screen to go back to
window.appBack = () => { const up = S && PARENT[route()]; if (up) go(up); return !!up }

function render(force = false) {
  if (!S) return
  const r = route()
  const sig = JSON.stringify([r, S, people.length])
  if (!force && sig === lastSig) return
  lastSig = sig
  const same = r === lastRoute
  lastRoute = r
  if (!same) ui.search = ''
  const focus = document.activeElement?.id
  const at = document.activeElement?.selectionStart
  const y = window.scrollY
  if (ui.rec && r !== 'new') stopRecording() // he left the screen: nothing records unseen
  $app.innerHTML = r === 'login' ? viewLogin() : VIEWS[r]()
  $app.classList.toggle('with-nav', !!$app.querySelector('.nav'))
  paint()
  // Redrawn while he was typing: put the cursor and the scrolling back
  const el = same && focus && document.getElementById(focus)
  if (el) { el.focus({ preventScroll: true }); try { el.setSelectionRange(at, at) } catch { /* not a text box */ } }
  window.scrollTo(0, same ? y : 0)
}

// The list of people, without redrawing the search box he types in
function paint() {
  const box = document.getElementById('people')
  if (!box) return
  box.innerHTML = peopleList()
  paintPicked()
}
function paintPicked() {
  const all = document.getElementById('all')
  if (!all) return
  document.getElementById('picked').textContent = `${fmtNum(draft.picked.size)} of ${fmtNum(reachable().length)} chosen`
  all.textContent = allPicked() ? 'Clear' : 'Select all'
  all.hidden = !pickable().length
}

// Anything edited after the review means reviewing again, so what was reviewed is what gets sent
function edited() {
  draft.check = null
  draft.card = null
  draft.agreed = false
}

async function loadPeople() {
  if (S.contacts.rev !== peopleRev) {
    const res = await api('/api/contacts')
    people = res.people
    peopleRev = res.rev
    const known = new Set(reachable().map((p) => p.phone))
    const picked = [...draft.picked].filter((p) => known.has(p))
    if (picked.length !== draft.picked.size) { draft.picked = new Set(picked); edited() }
    render(true)
  }
  const sig = S.bulk && [S.bulk.id, S.bulk.sent, S.bulk.left, S.bulk.failed].join()
  if (route() === 'contacts' && sig && sig !== resultsSig) {
    results = new Map((await api('/api/bulk/rows')).map((r) => [r.phone, r.status]))
    resultsSig = sig
    render(true)
  }
}

// Inside the Android app: it asks for permission once, reads the contacts and hands them back here
let contactsAsked = false
window.onPhoneContacts = async (list) => {
  if (!list) return toast("Allow contacts for this app in the phone's Settings, then try again")
  try {
    const { found, ...state } = await api('/api/contacts/import', { people: list })
    S = state
    await loadPeople()
    toast(`${count(found, 'number', 'numbers')} from this phone`)
  } catch (e) { toast(e.message) }
}

async function poll() {
  try {
    const before = changes
    const state = await api('/api/state')
    if (before === changes) S = state
    render()
    if (inside()) await loadPeople()
    if (phoneApp && linked() && !contactsAsked) { contactsAsked = true; phoneApp.loadContacts() }
  } catch (e) {
    // A wrong key, or a lockout: asking again would only count as more wrong tries
    if (e.status === 401 || e.status === 429) { $app.innerHTML = viewNoKey(e.message, e.status); return }
    if (!S) $app.innerHTML = viewNoKey(e.message)
  }
  setTimeout(poll, 2000)
}

// ---------- photos, videos and files ----------

// A picture of what is drawn, at most `max` pixels wide or high
function shrink(source, width, height, max) {
  const scale = Math.min(1, max / Math.max(width, height))
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(width * scale))
  c.height = Math.max(1, Math.round(height * scale))
  const x = c.getContext('2d')
  x.fillStyle = '#fff' // behind see-through pictures, which would turn black as JPEG
  x.fillRect(0, 0, c.width, c.height)
  x.drawImage(source, 0, 0, c.width, c.height)
  return c
}
const thumbOf = (source, width, height) => shrink(source, width, height, 96).toDataURL('image/jpeg', 0.6).split(',')[1]

// The card WhatsApp shows under a link: the title and text of the page, and its picture made small
async function cardOf(link) {
  const page = await api('/api/preview', { link }).catch(() => null)
  if (!page) return null
  const { image, ...card } = page
  if (image) {
    const img = new Image()
    img.src = image
    try { await img.decode(); card.thumb = shrink(img, img.naturalWidth, img.naturalHeight, 192).toDataURL('image/jpeg', 0.7).split(',')[1] } catch { /* the card goes without it */ }
  }
  return card
}

// The first moment of a video, its size and length. A video this phone can't open still goes, without a preview.
function videoFacts(url) {
  return new Promise((resolve) => {
    const v = document.createElement('video')
    const give = (facts) => { clearTimeout(late); v.removeAttribute('src'); v.load(); resolve(facts) }
    const late = setTimeout(give, 8000, {})
    v.muted = true
    v.playsInline = true
    v.preload = 'auto'
    v.onloadeddata = () => { v.currentTime = Math.min(0.1, v.duration / 2 || 0) }
    v.onseeked = () => {
      try { give({ thumb: thumbOf(v, v.videoWidth, v.videoHeight), width: v.videoWidth, height: v.videoHeight, seconds: v.duration }) } catch { give({}) }
    }
    v.onerror = () => give({})
    v.src = url
  })
}

async function addMedia(file, asFile) {
  let blob = file
  let facts = {}
  let name = file.name
  const voice = asFile && await isVoice(file)
  if (voice) { ({ blob, ...facts } = await voiceFacts(file)); asFile = false }
  // Photos become a JPEG of up to 1600 pixels, like WhatsApp does itself. A moving GIF would stop moving, so it goes as a file.
  if (!asFile && !voice && file.type.startsWith('image/') && file.type !== 'image/gif') {
    let bmp
    try { bmp = await createImageBitmap(file) } catch { throw new Error('This phone cannot open that photo. Add it with File instead.') }
    const c = shrink(bmp, bmp.width, bmp.height, 1600)
    blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.85))
    name = name.replace(/\.\w+$/, '') + '.jpg'
    facts = { thumb: thumbOf(c, c.width, c.height), width: c.width, height: c.height }
  }
  if (blob.size > 64 * 1024 * 1024) throw new Error('That file is larger than 64 MB')
  // As a file, even a photo or video: a neutral type keeps it from opening as one
  const type = voice ? 'audio/ogg' : asFile && /^(image|video)\//.test(blob.type) ? 'application/octet-stream' : blob.type || 'application/octet-stream'
  const media = await api('/api/media', blob, { 'content-type': type, 'x-name': encodeURIComponent(name) })
  const preview = URL.createObjectURL(blob)
  if (media.kind === 'video') facts = await videoFacts(preview)
  dropMedia()
  draft.media = { ...media, ...facts, preview }
}

// what: 'stop' keeps the recording, anything else throws it away
async function stopRecording(what) {
  const { rec, timer } = ui.rec
  ui.rec = null
  clearInterval(timer)
  if (what !== 'stop') return rec.cancel()
  const { blob } = await rec.stop()
  await addMedia(new File([blob], 'Voice note.ogg', { type: 'audio/ogg' }), true)
}

function dropMedia() {
  if (draft.media) URL.revokeObjectURL(draft.media.preview)
  draft.media = null
  edited()
}

// ---------- actions ----------

// Taps that need a second tap to confirm
function armed(what) {
  clearTimeout(armed.t)
  if (ui.armed === what) { ui.armed = ''; return true }
  ui.armed = what
  render(true)
  armed.t = setTimeout(() => { ui.armed = ''; render(true) }, 4000)
  return false
}

async function busy(what, fn) {
  if (ui.busy) return
  ui.busy = what
  render(true)
  try { await fn() } catch (e) { toast(e.message) } finally { ui.busy = ''; render(true) }
}

const payload = () => {
  const { id, kind, thumb, width, height, seconds, waveform } = draft.media || {}
  const voice = kind === 'voice'
  return {
    phones: chosen(), csv: draft.who === 'csv' ? draft.csv : '', message: voice ? '' : draft.message, link: voice ? '' : draft.link, skipSent: !draft.again,
    media: id && { id, thumb, width, height, seconds, waveform }, preview: draft.card
  }
}

const actions = {
  'get-code'() {
    const phone = (document.getElementById('phone')?.value || ui.phone || S.wa.phone || '').trim()
    if (!phone) return toast('Type the WhatsApp number first')
    ui.phone = phone
    return busy('login', async () => { S = await api('/api/link', { phone }) })
  },
  'get-qr'() { return busy('login', async () => { S = await api('/api/link', { qr: true }) }) },
  'use-number'() { return busy('login', async () => { S = await api('/api/unlink', {}) }) },
  async 'copy-code'(el) {
    const code = el.dataset.code
    if (phoneApp) { phoneApp.copy(code); phoneApp.openWhatsApp(); return toast('Code copied') }
    try { await navigator.clipboard.writeText(code); toast('Code copied') } catch { toast('Copy failed. Type it in: ' + code) }
  },
  logout() {
    if (!armed('logout')) return
    return busy('logout', async () => { S = await api('/api/unlink', {}); people = []; peopleRev = null; contactsAsked = false; draft = blankDraft(); toast('Logged out') })
  },
  set(el) {
    const { name, value } = el.dataset
    if (name === 'filter') ui.filter = value
    else if (name === 'who') { draft.who = value; edited() } else return busy('pace', async () => { S = await api('/api/pace', { [name]: JSON.parse(value) }) })
    render(true)
  },
  'phone-contacts'() { phoneApp.loadContacts() },
  all() {
    const clear = allPicked()
    for (const p of pickable()) { if (clear) draft.picked.delete(p.phone); else draft.picked.add(p.phone) }
    edited()
    paint()
  },
  'drop-media'() { dropMedia(); render(true) },
  rec() {
    return busy('mic', async () => {
      const rec = await record()
      const since = Date.now()
      ui.rec = { rec, since, timer: setInterval(() => { const c = document.getElementById('clock'); if (c) c.textContent = fmtClock((Date.now() - since) / 1000) }, 500) }
    })
  },
  'rec-stop'() { return busy('media', () => stopRecording('stop')) },
  'rec-cancel'() { return busy('mic', () => stopRecording()) },
  check() {
    if (!draft.message.trim() && !draft.link.trim() && !draft.media && !(draft.who === 'csv' && draft.csv)) return toast('Write a message, or add a photo, video, file or link')
    if (draft.who === 'csv' ? !draft.csv : !chosen().length) return toast(draft.who === 'csv' ? 'Choose the CSV file first' : 'Choose who gets it first')
    return busy('check', async () => {
      const asked = JSON.stringify(payload())
      const check = await api('/api/bulk/check', payload())
      if (asked !== JSON.stringify(payload())) return // edited meanwhile
      const card = check.link && await cardOf(check.link)
      if (asked !== JSON.stringify(payload())) return
      edited()
      draft.check = check
      draft.card = card || null
      go('review')
    })
  },
  test() {
    return busy('test', async () => {
      const p = payload()
      const own = !p.message.trim() && draft.check.sample[0]?.text // the link is in it already
      await api('/api/test', own ? { ...p, message: own, link: '' } : p)
      toast('Sent. Look in the chat with yourself in WhatsApp.')
    })
  },
  status() {
    const { text, id, type } = statusPost()
    if (!phoneApp.postStatus(text, id, type)) toast('WhatsApp is not on this phone')
  },
  start() {
    return busy('start', async () => {
      S = await api('/api/bulk/start', { ...payload(), agreed: draft.agreed })
      dropMedia()
      draft = blankDraft()
      go('sending')
    })
  },
  bulk(el) { return busy('bulk', async () => { S = await api('/api/bulk/' + el.dataset.do, {}); if (el.dataset.do === 'retry') go('sending') }) },
  stop() {
    if (!armed('stop')) return
    return busy('stop', async () => { S = await api('/api/bulk/stop', {}); go('results') })
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]')
  if (el && !el.disabled) actions[el.dataset.act]?.(el)
})

document.addEventListener('input', (e) => {
  const t = e.target
  if (t.id === 'phone') ui.phone = t.value
  if (t.id === 'search') { ui.search = t.value; paint() }
  if (t.id === 'message' || t.id === 'link') { draft[t.id] = t.value; edited() }
})

document.addEventListener('change', async (e) => {
  const t = e.target
  if (t.dataset.phone) {
    if (t.checked) draft.picked.add(t.dataset.phone); else draft.picked.delete(t.dataset.phone)
    edited()
    paintPicked()
  }
  if (t.id === 'agree') { draft.agreed = t.checked; render(true) }
  if (t.id === 'again') {
    const before = draft.check
    draft.again = t.checked
    await actions.check()
    if (draft.check === before) { draft.again = !draft.again; render(true) } // it failed, so the review still shows the old choice
  }
  const file = t.type === 'file' && t.files[0]
  if (!file) return
  if (t.id === 'visual' || t.id === 'document') return busy('media', () => addMedia(file, t.id === 'document'))
  if (/\.xlsx?$/i.test(file.name)) return toast('In Excel, save it as CSV UTF-8 first')
  if (file.size > 10 * 1024 * 1024) return toast('That file is larger than 10 MB')
  if (t.id === 'csv') {
    Object.assign(draft, { csv: await textOf(file), csvName: file.name })
    edited()
    render(true)
  }
  if (t.id === 'vcf') {
    busy('import', async () => {
      const { found, ...state } = await api('/api/contacts/import', { text: await textOf(file) })
      S = state
      await loadPeople()
      toast(`${count(found, 'number', 'numbers')} added`)
    })
  }
})

window.addEventListener('hashchange', () => { render(); if (S && inside()) loadPeople().catch(() => {}) })

if (!phoneApp && 'serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {})
if (!key) $app.innerHTML = viewNoKey('This page needs its access key.')
else poll()
