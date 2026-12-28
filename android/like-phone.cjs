// Makes a computer's Node behave like the one in the Android app, which is built without ICU (Unicode data).
// Used by android/build.mjs to check the bundle before it goes into the app.
void [globalThis.fetch, globalThis.WebSocket, require('node:http').WebSocket] // newer versions need the full one for these, so they load first
const Real = globalThis.TextDecoder
globalThis.TextDecoder = class extends Real {
  constructor (encoding = 'utf-8', options = {}) {
    if (options?.fatal) throw Object.assign(new TypeError('"fatal" option is not supported on Node.js compiled without ICU'), { code: 'ERR_NO_ICU' })
    if (!/^(utf-?8|utf-?16(le)?)$/i.test(encoding)) throw new RangeError(`The "${encoding}" encoding is not supported`)
    super(encoding, options)
  }
}
delete globalThis.Intl
// Android starts apps in a way that makes Node ignore TMPDIR, so it falls back to a folder phones don't have
require('node:os').tmpdir = () => '/tmp'
require('node:module').syncBuiltinESMExports()
delete globalThis.crypto
