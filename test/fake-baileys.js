// A stand-in for the WhatsApp library, so the server can be tested without a real number.
// The tests drive it: they decide what a code request or a send does, and they play WhatsApp's events.

import { EventEmitter } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const fake = (globalThis.__fakeWa ??= {
  sockets: [], // every socket the server made, newest last
  sent: [], // every message the server sent: { jid, content }
  codes: [], // every code registered with WhatsApp
  versions: [], // the WhatsApp version each socket was started with
  latest: [2, 3000, 999], // the version the lookup finds
  lock: { isActive: false }, // WhatsApp's answer about new chats
  quota: { total_quota: -1 },
  notOnWhatsApp: [], // numbers without WhatsApp
  otherJid: {}, // numbers WhatsApp knows by another one, as in Brazil: asked for -> its own
  checks: [], // every question which numbers are on WhatsApp: a list of numbers each
  tokens: {}, // contact tokens saved with the login: jid -> { token }
  numbers: {}, // hidden id (lid) -> number
  msgCount: 0,
  pairing: null, // optional: async (phone) => code, or throw
  send: null // optional: async (jid, content) => result, or throw
})

export const DEFAULT_CONNECTION_CONFIG = { version: [2, 3000, 1] }
export const DisconnectReason = { loggedOut: 401, timedOut: 408, connectionClosed: 428, restartRequired: 515 }
export const Browsers = { macOS: () => ['Mac OS', 'Chrome', '14'] }
export const jidNormalizedUser = (jid) => {
  if (!jid) return ''
  const [user, server] = String(jid).split('@')
  return user.split(':')[0] + '@' + server
}
// Keeps the login in creds.json, like the real one, which also falls back to the copy from before the last save,
// and throws if neither can be read
export async function useMultiFileAuthState (dir) {
  const file = join(dir, 'creds.json')
  let creds, broken
  for (const f of [file, file + '.bak']) try { creds ??= JSON.parse(readFileSync(f, 'utf8')) } catch (e) { if (e.code !== 'ENOENT') broken = e }
  if (!creds && broken) throw broken
  creds ??= { registered: false } // a new login
  const keys = { get: async (type, ids) => type === 'tctoken' ? Object.fromEntries(ids.map((id) => [id, id === '__index' ? { token: Buffer.from(JSON.stringify(Object.keys(fake.tokens))) } : fake.tokens[id]])) : {} }
  return { state: { creds, keys }, saveCreds: async () => writeFileSync(file, JSON.stringify(creds)) }
}

// error: what the real one adds, { message, data }
const closeWith = (ev, statusCode, error) =>
  ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode }, ...error } } })

export async function fetchLatestBaileysVersion () { return { version: fake.latest } }

export default function makeWASocket ({ version, auth }) {
  fake.versions.push(version)
  const ev = new EventEmitter()
  const s = {
    ev,
    signalRepository: { lidMapping: { async getPNForLID (lid) { if (fake.numbers[lid] instanceof Error) throw fake.numbers[lid]; return fake.numbers[lid] || null } } },
    user: null,
    async requestPairingCode (phone, code) {
      code ??= fake.pairing ? await fake.pairing(phone) : 'ABCD1234'
      fake.codes.push(code)
      Object.assign(auth.creds, { me: { id: phone + '@s.whatsapp.net' }, pairingCode: code })
      ev.emit('creds.update')
      return code
    },
    // Like the real one: it takes many at once, and leaves out those that are not on WhatsApp
    async onWhatsApp (...phones) {
      fake.checks.push(phones)
      if (fake.check) await fake.check(phones)
      return phones.filter((p) => !fake.notOnWhatsApp.includes(p)).map((p) => ({ jid: (fake.otherJid[p] || p) + '@s.whatsapp.net', exists: true }))
    },
    async fetchAccountReachoutTimelock () { ev.emit('connection.update', { reachoutTimeLock: fake.lock }) },
    async fetchNewChatMessageCap () { return fake.quota },
    async sendMessage (jid, content) {
      if (fake.send) await fake.send(jid, content)
      fake.sent.push({ jid, content })
      return { key: { id: 'MSG' + (++fake.msgCount), remoteJid: jid, fromMe: true } }
    },
    end () { closeWith(ev, DisconnectReason.connectionClosed) },
    async logout () { closeWith(ev, DisconnectReason.loggedOut) },
    // test helpers: play WhatsApp's side
    qr () { ev.emit('connection.update', { qr: 'qr-data' }) },
    open (me = '923000000009:7@s.whatsapp.net', lid = '55500011122:7@lid') {
      s.user = { id: me, lid } // WhatsApp knows each number by its phone number and by a hidden id (lid)
      auth.creds.account = {}
      ev.emit('creds.update')
      ev.emit('connection.update', { connection: 'open' })
    },
    close (statusCode, error) { closeWith(ev, statusCode, error) }
  }
  fake.sockets.push(s)
  return s
}
