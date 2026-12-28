// Draws the app icon and renders every size phones need into public/icons/.
// Run after changing the design: node scripts/make-icons.mjs
// (First: npm install --no-save sharp)

import sharp from 'sharp'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public')
const BLUE = '#2346D8'
const AMBER = '#F3B27A'

// The paper plane and its trail, drawn on a 512 grid, centred on (256, 256)
const glyph = (face = '#FFFFFF', fold = '#C9D3FA', trail = AMBER) => `
  <path d="M392 124 L112 244 L214 286 Z" fill="${face}"/>
  <path d="M392 124 L214 286 L258 392 Z" fill="${fold}"/>
  <circle cx="160" cy="352" r="16" fill="${trail}"/>
  <circle cx="118" cy="394" r="12" fill="${trail}"/>`

// scale < 1 shrinks the glyph around the centre, so it sits inside the safe zone of round and squircle masks
const art = ({ background, radius = 0, scale = 1, face, fold, trail }) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  ${background ? `<rect width="512" height="512" rx="${radius}" fill="${background}"/>` : ''}
  <g transform="translate(256 256) scale(${scale}) translate(-256 -256)">${glyph(face, fold, trail)}</g>
</svg>`

const icons = {
  'icon.svg': art({ background: BLUE, radius: 112 }), // favicon and "any" icon
  'icons/icon-192.png': [art({ background: BLUE, radius: 42 }), 192],
  'icons/icon-512.png': [art({ background: BLUE, radius: 112 }), 512],
  'icons/maskable-512.png': [art({ background: BLUE, scale: 0.78 }), 512], // Android crops this to its own shape
  'icons/apple-180.png': [art({ background: BLUE }), 180] // iPhones round the corners themselves
}

await mkdir(join(PUBLIC, 'icons'), { recursive: true })
for (const [file, spec] of Object.entries(icons)) {
  if (typeof spec === 'string') await writeFile(join(PUBLIC, file), spec.trim() + '\n')
  else await sharp(Buffer.from(spec[0])).resize(spec[1], spec[1]).png().toFile(join(PUBLIC, file))
  console.log('made', file)
}
