// Fills in what Node for Android lacks. Loaded before everything else in the app.
import { webcrypto } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'

globalThis.crypto ??= webcrypto

// Photos, videos and files are encrypted into a temporary file first. On Android, Node ignores TMPDIR and picks /tmp,
// which phones don't have.
if (process.env.TMPDIR) {
  os.tmpdir = () => process.env.TMPDIR
  syncBuiltinESMExports() // so `import { tmpdir } from 'os'` in the libraries gets this one too
}

// Built without ICU, it refuses { fatal: true } ("throw on broken text"), which the WhatsApp library asks for as it loads
try { new TextDecoder('utf-8', { fatal: true }) } catch {
  const Basic = globalThis.TextDecoder
  globalThis.TextDecoder = class TextDecoder extends Basic {
    #strict
    constructor (encoding = 'utf-8', { fatal = false, ignoreBOM = false } = {}) {
      super(encoding, { ignoreBOM })
      this.#strict = fatal && this.encoding === 'utf-8'
    }

    get fatal () { return this.#strict }

    decode (input, options) {
      if (!this.#strict || input === undefined) return super.decode(input, options)
      const bytes = ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : Buffer.from(input)
      if (!isUtf8(bytes)) throw new TypeError('The encoded data was not valid for encoding utf-8')
      const text = bytes.toString('utf8')
      return !this.ignoreBOM && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
    }
  }
}
