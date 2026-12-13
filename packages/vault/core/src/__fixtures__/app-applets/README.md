# The Parachute app's own applets, as fixtures

Copied unchanged (each file with `.txt` added, so no TypeScript build compiles it) from ParachuteComputer/parachute `applets/` (T-721), so `applet-code-check.test.ts` can hold the
code check to zero errors on real, shipped applets:

- `accounts`, `area`, `capture-0` (its `capture.tsx`), `home`, `journal`, `mail`, `matrix`, `room` (a component),
  `rooms`, `today`: branch `main` (the released app).
- `capture` (with its own files in `capture/`), `parts`, `starter` (with its manifest, `starter.json`): branch `next`
  at 77aa36c47ed4c2166408c98937cff9a087a40889.

To hold the check to every applet in an app checkout instead, set `PARACHUTE_APP_APPLETS` to its `applets/` folder.
