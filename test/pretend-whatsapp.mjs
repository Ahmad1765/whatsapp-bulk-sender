// A pretend WhatsApp for trying the app on a phone without an account: npm run apk -- pretend
// It accepts any code after 12 seconds. Messages go nowhere: they are printed, and "arrive" after a moment.
// Photos, videos, voice notes and files are prepared by the real library, up to the upload: that part failed on a phone once.

import { statSync } from 'node:fs'
import pino from 'pino'
import { generateWAMessageContent } from '../node_modules/baileys/lib/index.js'
import make, { fake } from './fake-baileys.js'
export * from './fake-baileys.js'

fake.send = async (jid, c) => {
  const media = c.image || c.video || c.document || c.audio
  if (media) {
    const upload = async (path) => { console.log('encrypted', path, statSync(path).size); return { mediaUrl: 'https://x/y', directPath: '/y' } }
    await generateWAMessageContent(c, { logger: pino({ level: 'silent' }), upload })
  }
  console.log('SENT', jid, c.text || c.caption || '', c.linkPreview ? `card: ${c.linkPreview.title}, picture ${c.linkPreview.jpegThumbnail?.length || 0} bytes` : '', c.ptt ? `voice note, ${c.seconds} seconds` : '', media ? `${Object.keys(c)[0]}, ${statSync(media.url).size} bytes` : '')
}

export default function makeWASocket (options) {
  const s = make(options)
  const { creds } = options.auth
  if (creds.account || creds.accepted) setTimeout(() => s.open(), 1500)
  else {
    setTimeout(() => s.qr(), 800)
    const waiting = setInterval(() => {
      if (!creds.pairingCode) return
      clearInterval(waiting)
      setTimeout(() => { creds.accepted = true; s.ev.emit('creds.update'); s.close(515) }, 12000)
    }, 300)
  }
  const send = s.sendMessage
  s.sendMessage = async (...a) => {
    const sent = await send(...a)
    setTimeout(() => s.ev.emit('messages.update', [{ key: sent.key, update: { status: 3 } }]), 1500)
    return sent
  }
  return s
}
