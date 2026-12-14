# T-668 Phase 2.3 progress (mts bfkm23sf)

Done
- hub: push-crypto (RFC 8291 sealer, VAPID), push-store (additive tables, schema stays 24), push-ssrf (resolve-and-pin),
  push-deliver, push-routes (/account/push/*, /internal/push/deliver), push-loopback credential; person claim in jwt-sign.
- vault: person claim parsed (write-stamp parsePersonClaim → auth.person); push-outbox (lazy table, G7, drain, purge timer);
  wired in vault-store + start-vault. cli restore clears outboxes.
- tests: hub push-crypto; vault push-outbox, notifications-routes person claim.

Next
- hub tests: ssrf, routes, deliver outcomes, person claim; cli restore test; e2e (serve --embedded + TLS mock push server).
- parachute.yaml push.trusted_hosts; docs; review; PR.

Baselines (0b4905b9): vault core 2580/0, vault src 3447/0, hub (running).
