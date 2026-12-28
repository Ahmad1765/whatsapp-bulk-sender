# WhatsApp bulk sender

Read `DESIGN.md` before changing anything: section 7 has the rules that must stay true, section 8 the steps for a safe
change, section 9 where to look for each kind of bug. Keep it up to date in the same change.

- Tests first, always (the owner asked for it): write the test, run it, see it fail, then write the code. `npm test` must pass.
- Login, `android/node18.js` or library changes: also `npm run check:login`.
- Never call a version finished on tests alone: they use a fake WhatsApp. Say what was not tried on a real phone.
- Never delete or print `android/signing/`, `auth/` or `data/`.
