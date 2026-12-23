---
"@modulus-learning/host-tanstack-start": patch
---

fixed packaged pages showing unstyled for a moment on a full page load, including a large chevron on the admin sign-in page. The `modulus()` Vite preset now builds all client CSS into one stylesheet, which the server links on every page
