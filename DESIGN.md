# System design

How the bulk sender works, what must stay true, and where to look when something breaks. Read it before changing code.
`README.md` explains how to use the app; this explains how it is built.

## 1. What it is

An Android app that logs in to any WhatsApp account as a linked device and sends one message (text, photo, video, file,
link) to many people, one at a time. The same program also runs on a laptop with `npm start`.

**In scope:** login, contacts, bulk sending, results. **Removed on purpose** by the owner on 2026-12-26: communities,
channels, scheduling, Status copies, push notifications. Don't add them back unasked.

## 2. The parts

```
Android app (com.bulksender.app)
├── MainActivity.java    the window: a WebView showing the screens; reads the phone's contacts, copies the code,
│                        opens WhatsApp, picks files, handles Back
├── SenderService.java   foreground service: starts Node, shows progress, keeps the phone awake while sending
├── bridge.cpp           starts Node inside the app's process and saves what it prints to log.txt
└── Node 18 (libnode)    runs server.mjs = node18.js + server.js + libraries, bundled into one file
        │
        ├── http://127.0.0.1:<random port>  ←→  public/app.js (the screens), with a secret key
        └── Baileys, an unofficial library  ←→  WhatsApp's servers
```

| File | Job |
|---|---|
| `server.js` | Everything behind the screens: login, contacts, media, sending, limits, the small web server |
| `public/app.js`, `styles.css` | The screens. Holds only the message being written; everything else comes from the server |
| `android/node18.js` | Adds what Node on the phone lacks. Loaded before everything else |
| `android/like-phone.cjs` | Makes the laptop's Node as limited as the phone's, for checks |
| `android/build.mjs` | `npm run apk`: bundles, starts the bundle once under phone limits, builds and signs the app |
| `test/` | `pretend-whatsapp.mjs` is for a phone without an account. The rest: tests with a fake WhatsApp (`fake-baileys.js`). They never touch real accounts, `auth/` or `data/` |

## 3. What is saved

On the phone this is in the app's private folder `files/sender/`; on the laptop, in the project folder.

| Where | What | Notes |
|---|---|---|
| `auth/` | The WhatsApp login | Anyone with it can use the account. Never share, log or back up |
| `data/key.txt` | The key the screens use to talk to the server | Other apps on the phone could reach the port, so it is needed |
| `data/contacts.json` | Contacts: `phone → { name, file?, device? }` | Without a mark they came from WhatsApp, and go when he logs out |
| `data/bulk.json` | The current or last send, today's counts, limits, STOP list, who wrote before | The STOP list must never be lost |
| `data/media/<id>` | The photo, video or file being sent | Only the newest and the one in the current send are kept |

`saver()` writes each file to `.tmp` and renames it, one write at a time, so a power cut can't leave half a file.

## 4. The login

```
disconnected ──Get code / QR──► starting ──► pairing (code or QR on screen)
     ▲                             ▲              │ connection lost: connect again, SAME code
     │                             └──────────────┤
     │ code older than 10 min,                    │ 515 = WhatsApp accepted it
     │ error 405, no internet, passkey            ▼
     └──────────────────────────────────── finishing ──► open ◄──► reconnecting
```

- `wa.linking` is `'code'` or `'qr'` while logging in, `wa.finishing` is true after WhatsApp accepts it.
- **A lost connection during login is normal.** He leaves the app to type the code, and phones drop it. `connect()` runs
  again and registers the same code again, so the one he copied keeps working for 10 minutes (`LINK_FOR`).
- If Android closes the app meanwhile, `resume()` finds the unfinished login in `auth/creds.json` and carries on.
- Saving and removing `auth/` go through one line (`credsSaved`), or clearing away an old login could remove the new one.
- `loginId` goes up with each new login, so a late save from the old one can't end up in the new one.
- The WhatsApp version is looked up at every connection. An old one is refused with error 405.
- Codes 402, 403, 406 and 440 (`REFUSED`) stop for good and explain why. Trying again would make a ban worse.

## 5. A send

Each person is a row: `waiting → sending → sent`, or `failed`, `invalid` (not on WhatsApp), `skipped` (replied STOP),
`unsure` (cut off halfway). `ack` says `delivered` or `read`. The send itself is `running`, `paused`, `stopped` or `done`.

`bulkTick()` runs every second and sends at most one message:

1. Stop if it isn't running, WhatsApp isn't connected, or the gap hasn't passed.
2. Pause if WhatsApp restricted the account (`lockUntil`) or `warningSign()` sees trouble.
3. `nextRow()` picks who is next. People who wrote to him before come first.
4. `sendBulkRow()` saves the row as `sending`, checks the number is on WhatsApp, then sends.
5. **WhatsApp can still refuse it afterwards.** `onStatus()` → `onRefused()` takes the "sent" back. Error 463 means
   the account may not start new chats: that person keeps their turn and everything pauses until the lock ends.

**Speed** (`AUTO`, `nextDay()`, `leftNow()`): one message every 10 seconds, with two daily limits.

| | First day | After a good, full day | At most | After a bad day |
|---|---|---|---|---|
| People who wrote to him before (`known`) | 100 | doubles | 1,000 | halves, at least 50 |
| New people (`fresh`) | 20 | 10 more | 50 | halves, at least 10 |

WhatsApp restricts numbers that start many *new* chats, at 15 to 50 a day by other developers' reports, whatever the
delay. That is why the limits differ. The numbers are estimates: WhatsApp publishes none.

## 6. The server's addresses

Every one needs the `x-key` header. Ten wrong keys lock that address out for 15 minutes.

| Address | Does |
|---|---|
| `GET /api/state` | Everything the screens show. Asked every 2 seconds, so keep it small |
| `POST /api/link` | Start a login: `{ phone }` or `{ qr: true }` |
| `POST /api/unlink` | Log out, or cancel a login |
| `GET /api/contacts` | All contacts. Asked for only when `contacts.rev` changes |
| `POST /api/contacts/import` | `{ people }` from the phone (replaces its earlier ones) or `{ text }` from a .vcf file |
| `POST /api/media` | The photo, video or file itself, at most 64 MB |
| `POST /api/bulk/check` | Reads the list and says who gets what. Sends nothing |
| `POST /api/bulk/start` | Starts. Needs `agreed: true` |
| `POST /api/bulk/pause`, `resume`, `stop`, `retry` | Controls |
| `GET /api/bulk/rows` | How each person in the last send did |
| `POST /api/pace` | Change the speed |
| `POST /api/test` | Send it to his own number |

The Android app gives the screens `window.Android` with `loadContacts()`, `copy(text)` and `openWhatsApp()`. The contacts
come back through `window.onPhoneContacts(list)`, and the Back button calls `window.appBack()`.

## 7. Rules that must stay true

Each one is here because breaking it would hurt someone, or already did.

1. **Nobody gets a message twice.** A row is saved as `sending` before it is sent. After a crash it becomes `unsure`
   and is never sent again by itself.
2. **"Sent" is never shown for a refused message.** Always handle status `0` in `onStatus()`.
3. **STOP is forever.** Check `optOuts` when the list is read and again just before sending. Never clear it.
4. **Stop when WhatsApp says stop.** While `lockUntil` is in the future nothing goes out, not even by hand.
5. **Nothing is sent without** the review screen and the agreement box.
6. **What was reviewed is what is sent.** Any edit calls `edited()`, which throws the review away.
7. **No tricks to hide from WhatsApp:** no fake typing, no random wording, no switching accounts. They don't prevent
   bans, and WhatsApp looks for them.
8. **A connection lost during login keeps the same code.**
9. **The phone's Node is not the laptop's Node.** It is version 18, without ICU: no `Intl`, no strict `TextDecoder`,
   and it ignores `TMPDIR`. Only
   `npm run apk` and a phone prove that something works there.
10. **Names and messages come from other people.** In `app.js` put them through `esc()`, always.
11. **`auth/`, `data/key.txt` and `android/signing/` stay private.** Losing `signing/` means nobody can update the app.
12. **The app never asks the internet for its screens.** Fonts and icons are inside it.

## 8. How to change it safely

1. Read the section above for the part you change.
2. Write a test **and run it: it must fail**, for the right reason. A test nobody saw fail may not catch anything.
3. Change the code. Keep it small.
4. `npm test`: all must pass, every time. One that fails now and then is a bug too: one like that hid a real login bug. `test/server.test.js` is login and contacts, `bulk.test.js` sending, `screens.test.js` the
   screens in a real Chrome.
5. Changed the login, `node18.js` or a library? `npm run check:login` cuts a real WhatsApp connection on purpose. It
   uses a made-up number, so it needs no account and disturbs nobody.
6. Raise `versionCode` and `versionName` in `android/app/build.gradle`, and `version` in `package.json`, then `npm run apk`.
7. Try the phone parts without an account: `npm run apk -- pretend`, install it on the emulator or a spare phone, and
   go through the list below. This found two bugs that no other test could.
8. Try it on a real phone before giving it to anyone: open it, log in, send a test to your own number.
9. Changed how it works? Update this file. A test fails if an address in section 6 is missing.

**The list for step 7.** `android/tap.py` can tap for you, by the words on the screen.

- Close the app while it starts, twice. It must open normally the third time.
- Get a code, leave the app, turn on airplane mode, come back, close the app, open it: the same code every time.
- Leave the app until the login is done, then come back: it asks for contacts, then for notifications.
- Add a photo, then a video, then a PDF with File. Send each. Use real sizes: a tiny one hid a bug. Screen off once.
- Kill it halfway (`adb shell run-as com.bulksender.app kill -9 PID`, not with the real version): it carries on by itself
  and nobody gets it twice.

The emulator is called `bulk`: `emulator -avd bulk -gpu swiftshader`, in `dev/android-toolchain/sdk/emulator`. It is slow.
Switch off Google Play services in it (`adb shell pm disable-user com.google.android.gms`), or they close the app.

**Updating Baileys:** pin the exact version, read its release notes and security advisories, then do steps 4 to 8. It
changes often, and WhatsApp can break old versions without warning.

## 9. When something breaks

First get the reason: on the phone, open the app again. If it could not start because of an error, or three times in a
row, it shows why. With a USB cable:
`adb logcat -s BulkSender BulkSenderNode`. On the laptop, read the terminal.

| What he sees | Look at |
|---|---|
| The app closes as it opens | The reason when it is opened again. Usually something the phone's Node lacks: `node18.js`, `like-phone.cjs`, or a file `build.mjs` didn't pack |
| "Refused the connection (405)" | WhatsApp wants a newer version: `fetchLatestBaileysVersion()` in `connect()`, or update Baileys |
| Back to the number page during login | The `close` part of `connect()`, then `resume()`. Run `npm run check:login` |
| WhatsApp says the code is wrong | He typed an older one, or `requestPairingCode()` made a new one instead of repeating it |
| Stuck on "Code accepted" | The connection after 515: is `auth/` saved before `connect()` reads it (`credsSaved`)? |
| Asked for a passkey | Baileys can't do it. He removes the passkey in WhatsApp, or uses another account |
| No contacts | The contacts permission, `loadContacts()` in `MainActivity` (Android refuses the question if the app isn't in front), then `setDeviceContacts()` |
| Shown as sent, but nobody got it | `onStatus()` and `onRefused()`: which error came back? |
| Sending stopped by itself | The reason is on the Sending screen: lock, STOP replies, low delivery, three failures, or today's limit |
| Sending stops with the screen off | The service or the phone's battery saver: `watch()` in `SenderService`, "Ignore battery optimization" |
| Photos or videos fail | `contentOf()`, `readMedia()`, and free space in the app's cache folder |
| Number banned or restricted | Not a bug. See section 5, and the official ways in `README.md` |

## 10. Known limits

- Baileys is unofficial and bulk messages are against WhatsApp's terms. The number can be banned whatever the app does.
- Android only. After the phone restarts, a send carries on when the app is next opened.
- One send at a time, one account at a time.
- Links arrive without a preview picture.
- `bulk.json` is written whole after each message. Fine for 10,000 people; more would need a database.

## 11. Why it is this way

| Decided | Why |
|---|---|
| Node inside the app, not a server | No laptop, no hosting cost, and the login never leaves the phone |
| One `server.js`, no framework | Small enough to read in one go, and it bundles into one file |
| Screens in a WebView | The same screens run on the laptop, so they can be tested in Chrome |
| Baileys, not WhatsApp's official platform | The owner wanted it free. The official platform costs about $0.047 a message in Pakistan |
| Design follows https://claude.ai/artifact/FQfDSTT22B52pjsipF17uo | The owner approved it |

### What went wrong before, and what it taught

| Version | Problem | Cause | Now |
|---|---|---|---|
| before 1.0 | Nobody could log in | Old WhatsApp version, error 405, tried forever | The version is looked up, and errors are shown |
| 1.0 | App closed as it opened | The phone's Node has no ICU | `node18.js`; every build starts the bundle under phone limits |
| 1.0–1.3 | Refused messages shown as sent | Refusals arrive later | `onRefused()` |
| 1.4 | Would have closed as it opened | A new library file wasn't packed | Found by the build check before anyone got it |
| 1.0–1.4 | Login went back to the number page in a loop | A lost connection threw the code away | The same code is kept; `npm run check:login` |
| 1.0–1.4 | "Could not start" shown while it ran fine | Android closed the app while it was starting | Only a real error, or three times in a row, counts |
| 1.0–1.4 | No contacts after the login | The question came while he was still in WhatsApp, so Android refused it | It waits until the app is in front |
| 1.2–1.6 | No photo, video or file could be sent ("ENOENT ... /tmp") | The phone's Node ignores `TMPDIR` and used `/tmp`, which phones don't have. The pretend WhatsApp skipped that step | `node18.js` sets it; the pretend WhatsApp now encrypts for real |
