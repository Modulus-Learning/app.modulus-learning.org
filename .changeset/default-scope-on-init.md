---
"@modulus-learning/core": patch
---

fixed `modulus db init` leaving a new database without the default scope row, which made direct activity launches fail with "activity scope not found": the bootstrap now creates the row, and the `2026-12-06-001-create-default-scope.sql` release script adds it to installations already initialised, on their next `modulus db upgrade`
