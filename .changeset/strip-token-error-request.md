---
"@borrowbetter/arpcsdk": patch
---

Rethrow gateway request failures (including token-exchange failures) as a plain Error with name and message only, so the ky Request and its auth header never reach a caller's logs
