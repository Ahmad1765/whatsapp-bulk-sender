// Builds the Android app. Run from the project folder: npm run apk
// Needs the Android tools in ANDROID_TOOLS (default: ~/dev/android-toolchain, with jdk-17 and sdk).
// It bundles server.js and public/ into the app, then makes BulkSender.apk. "npm run apk -- debug" makes one for the emulator, and
// "npm run apk -- pretend" one with a pretend WhatsApp, to try everything after the login without an account.

import { build } from 'esbuild'
import { packScreens } from './screens.mjs'
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const TOOLS = process.env.ANDROID_TOOLS || join(homedir(), 'dev', 'android-toolchain')
const NODE = 'https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v18.20.4/nodejs-mobile-v18.20.4-android.zip'
const pretend = process.argv[2] === 'pretend'
const type = pretend || process.argv[2] === 'debug' ? 'debug' : 'release'
const env = { ...process.env, JAVA_HOME: join(TOOLS, 'jdk-17'), ANDROID_HOME: join(TOOLS, 'sdk') }

// Node for Android, downloaded once
const lib = join(HERE, 'libnode')
if (!existsSync(join(lib, 'bin'))) {
  console.log('Downloading Node for Android')
  mkdirSync(lib, { recursive: true })
  const zip = join(HERE, 'libnode.zip')
  execFileSync('curl', ['-fL', '-o', zip, NODE], { stdio: 'inherit' })
  execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -Force '${zip}' '${lib}'`], { stdio: 'inherit' })
  rmSync(zip)
}

// The key that signs the app, made once. Losing it means nobody can update the app, only reinstall it.
const signing = join(HERE, 'signing')
if (!existsSync(join(signing, 'bulk-sender.jks'))) {
  mkdirSync(signing, { recursive: true })
  const password = randomBytes(16).toString('hex')
  execFileSync(join(TOOLS, 'jdk-17', 'bin', 'keytool'), ['-genkeypair', '-keystore', join(signing, 'bulk-sender.jks'), '-alias', 'bulk-sender',
    '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-storepass', password, '-keypass', password, '-dname', 'CN=Bulk Sender'])
  writeFileSync(join(signing, 'signing.properties'), `password=${password}\n`)
}

// One file with the server and its libraries. Node for Android is version 18, so what it lacks is added at the top.
const assets = join(HERE, 'app', 'src', 'main', 'assets', 'sender')
rmSync(assets, { recursive: true, force: true })
await build({
  stdin: { contents: "import './android/node18.js'; import './server.js'", resolveDir: ROOT }, outfile: join(assets, 'server.mjs'),
  bundle: true, platform: 'node', target: 'node18', format: 'esm', logLevel: 'warning', legalComments: 'none',
  ...(pretend && { alias: { baileys: join(ROOT, 'test', 'pretend-whatsapp.mjs') } }),
  external: ['sharp', 'jimp', 'link-preview-js', 'audio-decode'], // only for pictures and sound, which are not sent
  banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" }
})
await packScreens(join(assets, 'public'))
// The WhatsApp library reads this from beside the bundle as it starts
cpSync(join(ROOT, 'node_modules', 'baileys-core', 'dist', 'wasm'), join(assets, 'wasm'), { recursive: true })

// Start it once the way the phone will, so a bundle that would crash there never gets into the app
const trial = mkdtempSync(join(tmpdir(), 'bulk-sender-'))
cpSync(assets, trial, { recursive: true })
const run = spawn(process.execPath, ['-r', join(HERE, 'like-phone.cjs'), join(trial, 'server.mjs')], { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', PUBLIC_URL: 'http://127.0.0.1' } })
let said = ''
await new Promise((resolve, reject) => {
  const see = (d) => { said += d; if (said.includes('is running')) resolve() }
  run.stdout.on('data', see)
  run.stderr.on('data', see)
  run.on('exit', () => reject(new Error('The app would crash on a phone:\n' + said)))
  setTimeout(() => reject(new Error('The app does not start:\n' + said)), 20000).unref()
})
run.removeAllListeners('exit')
run.kill()
await new Promise(r => run.on('close', r))
rmSync(trial, { recursive: true, force: true })

const gradle = process.env.GRADLE || join(homedir(), '.gradle', 'wrapper', 'dists', 'gradle-8.14.3-bin')
const jar = globSync(join(gradle, '**', 'gradle-launcher-8.14.3.jar').replaceAll('\\', '/'))[0]
if (!jar) throw new Error('Gradle 8.14.3 not found in ' + gradle)
execFileSync(join(TOOLS, 'jdk-17', 'bin', 'java'), ['-cp', jar, 'org.gradle.launcher.GradleMain', '--console=plain', '-q', type === 'debug' ? 'assembleDebug' : 'assembleRelease'],
  { cwd: HERE, env, stdio: 'inherit' })
const out = join(ROOT, pretend ? 'BulkSender-pretend.apk' : type === 'debug' ? 'BulkSender-debug.apk' : 'BulkSender.apk')
cpSync(join(HERE, 'app', 'build', 'outputs', 'apk', type, `app-${type}.apk`), out)
console.log('Made', out)
