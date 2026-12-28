// Loader hook for the tests: the server's "baileys" import gets a fake, the others get the real ones.
const fakes = {
  baileys: new URL('./fake-baileys.js', import.meta.url).href,
  qrcode: new URL('../node_modules/qrcode/lib/index.js', import.meta.url).href,
  pino: new URL('../node_modules/pino/pino.js', import.meta.url).href
}

export async function resolve (specifier, context, next) {
  if (fakes[specifier]) return { url: fakes[specifier], shortCircuit: true }
  return next(specifier, context)
}
