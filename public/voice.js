// Recording a voice note. Browsers record Opus sound in a WebM file; WhatsApp plays voice notes only as Opus in an Ogg
// file. The sound inside is the same, so it is taken out of the one and put in the other, without converting it.

const WEBM = 'audio/webm;codecs=opus'
const OGG = 'audio/ogg;codecs=opus'

// Asks for the microphone and starts. stop() gives { blob, seconds, waveform }, cancel() throws the recording away.
export async function record() {
  if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error('Recording does not work here. Use the Android app, or add a voice note with File.')
  const type = [OGG, WEBM].find((t) => MediaRecorder.isTypeSupported(t))
  if (!type) throw new Error('This phone cannot record voice notes. Add one with File instead.')
  let stream
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } }) } catch (e) {
    throw new Error(e.name === 'NotFoundError' ? 'No microphone found' : "Allow the microphone for this app in the phone's Settings, then try again")
  }
  const parts = []
  const rec = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 32000 })
  rec.ondataavailable = (e) => parts.push(e.data)
  const ended = new Promise((resolve) => { rec.onstop = resolve })
  rec.start()
  const end = async () => {
    if (rec.state !== 'inactive') rec.stop()
    await ended
    for (const t of stream.getTracks()) t.stop() // the phone stops showing that the microphone is on
  }
  return {
    cancel: end,
    async stop() {
      await end()
      const bytes = new Uint8Array(await new Response(new Blob(parts)).arrayBuffer())
      return voiceFacts(new Blob([type === OGG ? bytes : webmToOgg(bytes)], { type: 'audio/ogg' }))
    }
  }
}

// The length, and the 64 bars WhatsApp draws. If this phone can't work them out, the voice note still goes.
export async function voiceFacts(blob) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)()
  try {
    const bytes = await new Response(blob).arrayBuffer()
    const sound = await new Promise((resolve, reject) => ctx.decodeAudioData(bytes, resolve, reject))
    const data = sound.getChannelData(0)
    const size = Math.max(1, Math.floor(data.length / 64))
    const bars = Array.from({ length: 64 }, (_, i) => { let sum = 0; for (let j = i * size; j < (i + 1) * size; j++) sum += Math.abs(data[j] || 0); return sum / size })
    const top = Math.max(...bars) || 1
    return { blob, seconds: sound.duration, waveform: bars.map((b) => Math.round(b / top * 100)) }
  } catch { return { blob } } finally { ctx.close() }
}

// Is this file a voice note already, like the ones saved from WhatsApp?
export async function isVoice(file) {
  const start = new Uint8Array(await new Response(file.slice(0, 64)).arrayBuffer())
  return String.fromCharCode(...start).includes('OpusHead')
}

// ---------- WebM to Ogg ----------

const OPEN = [0x18538067, 0x1F43B675, 0x1654AE6B, 0xAE, 0xA0] // Segment, Cluster, Tracks, TrackEntry, BlockGroup: look inside
const HEAD = 0x63A2 // CodecPrivate: how the sound was made
const BLOCKS = [0xA3, 0xA1] // SimpleBlock, Block: one piece of sound each

export function webmToOgg(webm) {
  let at = 0
  const number = (keepMark) => { // its first byte says how many bytes it has
    let length = 1
    while (length < 8 && !(webm[at] & (0x80 >> (length - 1)))) length++
    let n = keepMark ? webm[at] : webm[at] & (0xFF >> length)
    for (let i = 1; i < length; i++) n = n * 256 + webm[at + i]
    at += length
    return n
  }
  let head
  const packets = []
  while (at < webm.length) {
    const id = number(true)
    const size = number(false)
    if (OPEN.includes(id)) continue
    if (id === HEAD) head = webm.slice(at, at + size)
    else if (BLOCKS.includes(id)) packets.push(webm.slice(at + 4, at + size)) // after the track, the time and the flags
    at += size
  }
  if (!head || !packets.length) throw new Error('Nothing was recorded. Try again.')

  const text = (s) => Array.from(s, (c) => c.charCodeAt(0))
  const pages = []
  pages.push(page([head], 0, 2))
  pages.push(page([Uint8Array.from([...text('OpusTags'), 6, 0, 0, 0, ...text('sender'), 0, 0, 0, 0])], 0, 0))
  let time = 0
  let group = []
  let since = 0
  packets.forEach((p, i) => {
    group.push(p)
    time += samples(p)
    const last = i === packets.length - 1
    if (!last && time - since < 48000) return // about a second in each page
    pages.push(page(group, time, last ? 4 : 0))
    group = []
    since = time
  })
  const ogg = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
  pages.reduce((n, p) => { ogg.set(p, n); return n + p.length }, 0)
  return ogg

  function page(content, position, flags) {
    const sizes = []
    for (const p of content) { for (let n = p.length; n >= 0; n -= 255) sizes.push(Math.min(n, 255)) }
    const out = new Uint8Array(27 + sizes.length + content.reduce((n, p) => n + p.length, 0))
    const view = new DataView(out.buffer)
    out.set(text('OggS'))
    out[5] = flags // 2: the first page, 4: the last
    view.setUint32(6, position, true)
    view.setUint32(10, Math.floor(position / 2 ** 32), true)
    view.setUint32(14, 1, true) // which stream: there is only one
    view.setUint32(18, pages.length, true)
    out[26] = sizes.length
    out.set(sizes, 27)
    content.reduce((n, p) => { out.set(p, n); return n + p.length }, 27 + sizes.length)
    view.setUint32(22, checksum(out), true)
    return out
  }
}

// How much sound is in one piece, at 48,000 a second. Its first byte says so (RFC 6716, section 3.1).
function samples(packet) {
  const kind = packet[0] >> 3
  const one = kind < 12 ? [480, 960, 1920, 2880][kind & 3] : kind < 16 ? [480, 960][kind & 1] : [120, 240, 480, 960][kind & 3]
  return one * [1, 2, 2, packet[1] & 63][packet[0] & 3]
}

function checksum(bytes) { // the CRC every Ogg page carries
  let crc = 0
  for (const b of bytes) {
    crc ^= b << 24
    for (let i = 0; i < 8; i++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04C11DB7 : crc << 1
  }
  return crc >>> 0
}
