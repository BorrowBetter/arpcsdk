---
"@borrowbetter/arpcsdk": patch
---

Retry GET operations (`readLead`, `getApplicationStatus`, `getApplicationReadiness`) up to twice on network errors and 408/429/5xx, honouring `Retry-After`. Writes are still sent once.
