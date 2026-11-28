# TODO

Ordered by priority. Security first; each item names the reason, not just the
change.

## Security

- [ ] **Keep the lockfile current.** Run `npm audit` and add Dependabot/Renovate.
  Locked `hono` is 4.13.19 (latest 4.13.23) and the audit is clean as of
  2026-11-28. The published Hono issues target `bodyLimit()`, `mount()`, and the
  `TrieRouter`; none of those are used here, so treat updates as hygiene, not as
  live exposure — re-check that verdict if one of those APIs is adopted.
- [ ] **Decide and document CORS.** `/upload` is `Access-Control-Allow-Origin: *`
  so any site can spend a visitor's rate-limit budget. Recorded as intended in
  `SPEC.md`; narrow `origin` only if a private deployment needs it.
- [x] **Rate limit `GET /:filename`**: `READ_RATE_LIMITER`, 1200/min per IP,
  checked before the R2 lookup and failing open. Cached reads never reach the
  Worker, so only cold keys count; a WAF rule is still cheaper for a zone-wide
  ceiling.
- [ ] **Harden the theme cookie**: add `Secure`, add the `__Host-` prefix where
  the domain allows it, and drop the `document.cookie` write in favour of the
  existing `/?theme=` link so the cookie can become `HttpOnly`.
- [ ] **Structural checks for WebP and AVIF.** Today 12 signature bytes are
  enough, so arbitrary data can be stored under an image MIME type. Validate the
  RIFF size field and chunk type, and the `ftyp` box length and brand order.
- [ ] **Cap multipart parts** (e.g. 10) in `parseUpload()`; the byte cap bounds
  the total but not the per-part overhead. Keep `fileToUpload` first-wins.
- [ ] **Malicious-payload tests**: polyglot PNG+HTML, `%2F` in `/:filename`,
  text part instead of a file part, oversized chunked body with no
  `Content-Length`, deeply nested SVG (covered), used custom entity (covered).
- [ ] **Add `SECURITY.md`** with the reporting contact and the deployment
  assumptions the threat model relies on (Workers Cache on, R2 private, no
  transform worker).

## Behaviour

- [ ] **Reject empty files before the R2 round trip** (`413`/`400` instead of
  storing a zero-byte object that only the browser queue filters).
- [ ] **`--timeout` flag for the CLI** so a stalled connection has a bound
  shorter than the current 120 s `AbortSignal`.
- [ ] **`?theme=auto` on the upload result page** for parity with `/`.

## Documentation

- [ ] **Extend the README API section** with the error bodies, the replay
  semantics of `X-Catbox-Upload-Token`, and the fact that the fallback logo
  answers `200` for unknown canonical keys.
- [ ] **Note the `/favicon.svg` shadowing**: it matches the key regex, so that one
  key can never be uploaded, because static assets win on every path but `/`.
- [ ] **Keep `AGENTS.md` and `SPEC.md` in step** with any change to the sniff
  windows, headers, limits, or key regexes.

## Testing

- [ ] **Rate-limit integration test**: the 121st request in a window returns
  `429` with `Retry-After` (slow; tag it or use a lower limit in a test binding).
- [ ] **Replay test already exists** in `tests/upload.test.mjs`; extend it with
  the “same token, different bytes” case if the key derivation changes.
