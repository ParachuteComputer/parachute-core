# T-668 core push wire parity: progress

Done
- Vendored @openparachute/push (app 81297ea7, same hashes as Cloud) at packages/hub/src/vendor/push, imported as `#push`.
- Tests first (push.test.ts), red on 462ff004; then push-deliver.ts boxEnvelope + shape()/shapeWebPush(); routes take
  visible_only true/false/1/0 (null and the rest 400), web forced visible-only; vault read event carries source.
- Review round 1 (fresh subagent): `at` only a ULID; web visible-only at send; Topic from the envelope.
- Review round 2 (/code-review): reads ignore mutes; a refused shape is logged; browser frame always fits.
- Review round 3 (/code-review): nits (skipped counts as passed; grapheme cut). Cap reached.
- Checks: typecheck hub/cli/vault; push tests 30/30; vault src 3462/0, core 2586/0; cli push e2e; doors box 233/0
  with --check-golden; hub full suite: only expose*.test.ts fail, same 27 on 462ff004 (environment).

Next
- PR against next (not merged).
