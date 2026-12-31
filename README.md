# WhatsApp Bulk Sender

[![Tests](https://github.com/Ahmad1765/whatsapp-bulk-sender/actions/workflows/test.yml/badge.svg)](https://github.com/Ahmad1765/whatsapp-bulk-sender/actions/workflows/test.yml)

An Android app that sends one WhatsApp message to many people, each in their own private chat. It runs entirely on the
phone, with no server and no laptop. The same program also runs on a computer with Node.js.

| Log in | Write | Review | Results |
|---|---|---|---|
| ![Login screen](docs/login.png) | ![New message screen](docs/compose.png) | ![Review screen](docs/review.png) | ![Results screen](docs/results.png) |

> [!WARNING]
> This uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial library, and bulk messages are against
> WhatsApp's terms. The number can be banned, and the built-in limits don't prevent that. Use a number you can afford to
> lose, and only message people who agreed. This project is not affiliated with WhatsApp or Meta.

## Features

- **Any WhatsApp account:** log in with a code or a QR, as a linked device
- **Contacts from the phone,** from a `.vcf` file, or from a CSV with a separate message for each person
- **Text, photos, videos, voice notes, files up to 64 MB, and links** with their preview
- **Post it to your Status too:** on the Android app, one tap opens WhatsApp with it, and you choose My status
- **Review before sending:** see the message as they will, and send a test to your own number
- **Results for each person:** read, delivered, sent, or not sent and why
- **Automatic speed limits,** and it pauses by itself when WhatsApp or the replies show trouble
- **STOP is respected:** anyone who replies STOP is left out from then on, also as "please stop", "band karo" or "بند کرو"
- **No duplicates:** after a crash it carries on, and never sends the same person the message again by itself

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer.

```sh
git clone https://github.com/Ahmad1765/whatsapp-bulk-sender.git
cd whatsapp-bulk-sender
npm ci
npm start
```

Open the printed link on the computer, or on a phone on the same Wi-Fi. If Windows asks, allow Node.js on private
networks. Messages go out only while that window is open.

## Build the Android app

```sh
npm run apk
```

This makes `BulkSender.apk`. It has only been built on Windows, and needs:

- Node.js 22 or newer
- JDK 17 and the Android SDK, in the folders `jdk-17` and `sdk` inside `~/dev/android-toolchain`, or wherever
  `ANDROID_TOOLS` points. The SDK needs platform 36, NDK 27.1.12297006 and CMake 3.22.1.
- Gradle 8.14.3, in the usual Gradle wrapper folder, or wherever `GRADLE` points

The first build creates a signing key in `android/signing/`. **Back that folder up and keep it private.** It is not in
this repository, and without it nobody can update an app that is already installed. Raise `versionCode` in
`android/app/build.gradle` for each update.

## How to use it

1. **Log in:** type the WhatsApp number and tap Get code, then type the code into WhatsApp. To use another account:
   Settings, Log out.
2. **Contacts:** they load from the phone. Contacts, Import adds a contacts file (`.vcf`) from another phone.
3. **New message:** write it, add a photo, video, voice note, file or link, and choose people, everyone, or a CSV file.
4. **Review:** send a test to your own number, tick the box, send. Pause and Stop work at any time.
5. **Results:** who read it, who has it, and who was not reached and why.

In a CSV, the first column is the number and the second is that person's own message. In Excel, format the number column
as Text and save as **CSV UTF-8**.

Videos that are not MP4 or 3GP go as files, because not every phone can play them. Links come
with a preview when their page offers one; some sites, such as Instagram, refuse. Voice notes go without text.

## Sending limits

First every number is checked, and those not on WhatsApp are left out. Then one message goes out every 30 to 42 seconds (a new
random wait each time), first to people who wrote to this account before, with two daily limits:

| | First day | After a good, full day | At most |
|---|---|---|---|
| People who wrote to this account before | 250, doubling during the day while messages arrive well | stays | 1,000 |
| People who never did | 20 | 10 more | 50 |

About 100 an hour, and never more than 1,000 a day, in all.

Who already got the same photo, video, file or text in an earlier send is left out. The review screen says how many, and can
bring them back. A photo that was cropped, edited or saved again counts as another one.

Nothing goes out from 11:30 pm to 6 am, by the clock of the device it runs on (`BULK_QUIET_HOURS=off` turns that off).

A day is 24 hours from its first message. When its limit is used up, sending stops and carries on by itself the next day.

A bad day halves both. A new account starts over. Settings, Set it myself, gives one fixed limit instead; the small one for
new people stays.

After WhatsApp restricts the number, bans it or logs the app out, it starts again at 50 a day, 50 more after each good, full
day, and for a week only to people who wrote before. Settings shows what WhatsApp did and the reason it gave.

New people go slowly because WhatsApp restricts numbers that start many new chats. Developers report it after 15 to 50 a
day, whatever the delay between messages. For many new people, use the paid Business broadcasts in the WhatsApp Business
app, or the official WhatsApp Business Platform.

Sending pauses by itself when:

- WhatsApp restricts the account or slows it down, until the restriction ends
- WhatsApp warns the account about starting new chats
- more than 3% (and at least 3) reply STOP
- fewer than half of the messages arrive within 30 minutes
- 3 tries in a row fail, or the account is logged out

## Privacy

The device that runs it talks straight to WhatsApp, with no other server in between, and saves everything locally. None of
these folders are in this repository, and none should be shared:

- `auth/`: the WhatsApp login. Anyone with it can use the account.
- `data/`: the access key, contacts, the current or last send with its photo, video or file, and who got which message
- `android/signing/`: the key that signs the Android app

## Development

```sh
npm test               # everything, against a fake WhatsApp: no real number needed
npm run check:login    # cuts a real WhatsApp connection during login, with a made-up number
npm run apk -- pretend # an Android app with a pretend WhatsApp, to try without an account
```

The screen tests need Google Chrome or Microsoft Edge. Read [DESIGN.md](DESIGN.md) before changing anything: how it
works, what must stay true, how to change it safely, and where to look for each bug.

| Path | What it is |
|---|---|
| `server.js` | Login, contacts, sending, and the small web server |
| `public/` | The screens |
| `android/` | The Android app, and the script that builds it |
| `test/` | The tests, and the fake WhatsApp they use |
| `deploy/setup.sh` | Installs it on an Ubuntu server instead (`npm run pack` first) |

## Troubleshooting

**Login fails with "refused the connection (405)":** WhatsApp wants a newer version than the app announced. The app looks
up the current one at every connection, so check the internet and try again. If it stays, update the library:
`npm install baileys@latest`, then `npm test`.

For anything else, see [section 9 of DESIGN.md](DESIGN.md#9-when-something-breaks).

## Credits

Inspired by [nikhilmuz/WhatsApp-Bulk-Sender](https://github.com/nikhilmuz/WhatsApp-Bulk-Sender). Built with
[Baileys](https://github.com/WhiskeySockets/Baileys) and
[nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile).
