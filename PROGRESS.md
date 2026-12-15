# T-668 core push wire parity: progress

Done
- Vendored @openparachute/push (app 81297ea7, same hashes as Cloud) at packages/hub/src/vendor/push, imported as `#push`.
- Tests written first (push.test.ts): wire parity per detail, read, test, visible-only, visible_only 0/1, vendor hashes. Red on 462ff004.

Next
- push-deliver.ts: build the envelope as Cloud's vaultEnvelope, shape()/shapeWebPush() per device.
- push-routes.ts: visible_only 0/1; web forces visible_only? (Cloud does).
- vault push-outbox: read events carry source (thread hash includes it).
- cli push-e2e.test.ts: new envelope.
