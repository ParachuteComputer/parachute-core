# T-668 core push wire parity: progress

Done
- Vendored @openparachute/push (app 81297ea7, same hashes as Cloud) at packages/hub/src/vendor/push, imported as `#push`.
- Tests written first (push.test.ts): wire parity per detail, read, test, visible-only, visible_only 0/1, vendor hashes. Red on 462ff004.

- push-deliver.ts: boxEnvelope (as Cloud's vaultEnvelope) + shape()/shapeWebPush() per device; navigate from issuer.
- push-routes.ts: visible_only true/false/1/0 (null and the rest 400); web forces visible_only (as Cloud); detail null = preview; label refuses control characters.
- vault push-outbox: read events carry source (thread hash includes it); test red without it.
- cli push-e2e.test.ts: new envelope (passes).

Next
- full hub/vault suites, door contracts, review, PR.
