# SPEC.md

Technical contract for Catbox: an anonymous, permanent image host on Cloudflare
Workers with R2 storage. Public surface is the upload API, the HTML uploader, the full-screen
image viewer, and read-only image URLs. There are no accounts.

## Architecture

```
Browser (public/js/app.js)  CLI (cli/catbox)
            │                      │
            └──────── POST /upload ┘
                          │
                    Cloudflare Worker (Hono, src/index.ts)
                    ├── GET /            → themed uploader page
                    ├── POST /upload     → rate limit, parse, sniff, store
                    ├── GET /view/:key   → full-screen HTML viewer
                    └── GET /:filename   → R2 stream, logo fallback (or the
                                           viewer with ?view)
                          │
                    R2 bucket `catbox-images` (+ static assets binding)
```

| Module | Responsibility |
| --- | --- |
| `src/index.ts` | Routing, security headers, rate limit, upload and serve handlers |
| `src/image.ts` | Key formats, MIME/extension maps, byte-level format sniffing |
| `src/format.ts` | HTML/Markdown escaping, copy-format builders |
| `src/ui.ts` | Server-rendered HTML (home, viewer, upload result) |
| `src/themes.ts` | Theme registry, SRI pins, cookie name |
| `public/js/app.js` | Client queue, retries, copy, theme toggle |
| `public/js/viewer.js` | Viewer pan, pinch/wheel zoom, double-tap zoom |
| `public/css/viewer.css` | Dark viewer layout and controls |
| `cli/catbox` | Folder/single-file uploader with retries |

## API

### `POST /upload`

- `Content-Type: multipart/form-data`, file in the `fileToUpload` field.
- Optional `X-Catbox-Upload-Token`: UUID v4. Same token plus same bytes yields
  the same URL on every attempt (replay); a different token or different bytes
  yields a new object.
- Envelope cap 10 MiB + 256 KiB, enforced while the body streams. File cap 10 MiB.
- Accepted content: PNG, JPEG, GIF, WebP, AVIF, SVG, decided by bytes.
- Rate limit: ~120 attempts per minute per `cf-connecting-ip` per Cloudflare
  location. Rejections carry `Retry-After: 60`.
- Success: `201` for a new object, `200` for a replay, body
  `{ "url": "https://<origin>/<key>", "name": "<original name>" }`.
  `Accept: text/html` gets an HTML result page instead of JSON.
- Failures: `400` malformed multipart / missing file field / bad token,
  `413` too large, `415` not multipart or unsupported format,
  `429` rate limited, `500` internal, `503` key collision after five attempts.

### `GET /:filename`

`filename` must match exactly one of:

- `^[a-z0-9]{7,11}\.(png|jpe?g|gif|webp|avif|svg)$` (case-insensitive)
- `^[a-f0-9]{32}\.(png|jpg|gif|webp|avif|svg)$` (token replay key)
- `^[a-z0-9]{11}(?:png|jpg|gif|webp|avif|svg)$` (legacy dotless key)

- Stored object: `200`, streamed with its stored `Content-Type`.
- Canonical key with no object: `200` and the bundled logo, `Cache-Control:
  public, max-age=300`, `X-Robots-Tag: noindex`.
- Anything else: `404` plain text.
- Over the read limit: `429` plain text with `Retry-After: 60`.

### `GET /view/:filename`

- `filename` must match the same key regexes as `GET /:filename`; anything else
  is `404` plain text.
- Returns `200` `text/html` (the viewer, theme-free dark client) with
  `Cache-Control: public, max-age=3600` and `X-Robots-Tag: noindex`. It never
  reads R2; the page loads the image through `GET /:filename`.
- CSP: `default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self';
  base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.
- `GET /:filename?view` returns the same viewer HTML for a valid key and `404`
  for an invalid one, without touching the limiter or R2.

### `GET /`

Theme-aware uploader. `?theme=classic|dark|bootstrap` stores the choice and
redirects to `/`; `?theme=auto` clears it. Response is `Cache-Control: no-store`.

## Data model

| Item | Value |
| --- | --- |
| R2 key | `<11 random [a-z0-9]>.<ext>`, or `<32 hex>.` + ext for token replays |
| `Content-Type` | From the sniffed format (`image/png`, `image/jpeg`, …) |
| `Cache-Control` | `public, max-age=31536000, immutable` |
| Object metadata | None beyond the above |
| `catbox_theme` cookie | `Path=/; Max-Age=31536000; SameSite=Lax`; no `Secure`, no `HttpOnly`, no `__Host-` prefix (the client writes it too) |

Objects are never updated or deleted. `wrangler.jsonc` enables Workers Cache with
`cross_version_cache`, which is safe only because keys are create-only and
immutable.

## Security requirements

1. **Sniffing is bounded.** PNG chunk scan and SVG root resolution read the first
   4 KiB only. For a longer SVG, parsing stops at the first element once the root
   start tag is known, so cost does not grow with depth; only documents that fit
   in the window must be well formed. Saxes resolves namespaces by walking the
   open-element stack, so a whole-body parse is O(depth²) (273 KiB nested → 13 s;
   1 MiB → ~270 s).
2. **SVG protocol.** Only the predefined entities and character references
   exist; nothing is fetched, so there is no XXE or entity-expansion surface.
   `<!DOCTYPE …>` (including `DOCTYPE PUBLIC`) is accepted; a used custom entity
   is rejected.
3. **Served content is inert.** Type comes from the detector, `nosniff` blocks
   reinterpretation, and image responses carry `default-src 'none'; sandbox`, so
   an SVG opened directly has an opaque origin and runs no script.
4. **Storage is create-only** via `onlyIf.etagDoesNotMatch: '*'`.
5. **Path validation is lexical.** The three key regexes above; R2 keys are used
   literally, so no normalisation step exists to bypass.
6. **Headers.** `nosniff` and `Referrer-Policy: no-referrer` everywhere; HTML CSP
   as above (the viewer page loads only same-origin CSS, JS and image, with no
   inline scripts); `Cross-Origin-Resource-Policy: cross-origin` on images so
   third parties can embed them. The viewer's `filename` is validated with the
   same key regexes and escaped before it enters the HTML.
7. **Rate limiting** precedes the work it guards: `UPLOAD_RATE_LIMITER` (120/min)
   runs before parsing and R2 writes on `POST /upload`, `READ_RATE_LIMITER`
   (1200/min) before the R2 lookup on `GET /:filename`. Both key on
   `cf-connecting-ip`, are per location, and are throttles rather than quotas.
   Cache-answered reads never run the Worker and are not counted. A throwing
   binding fails open for reads and closed (500) for uploads.
8. **Escaping.** All HTML output is escaped server-side or written via
   `textContent`; copy formats escape `& < > " '` (HTML) and `\ [ ]` (Markdown).
9. **CORS** is `*` on `/upload` by design: the API is public and cookie-free.

Known trade-offs: an SVG whose root start tag does not fit in the first 4 KiB is
rejected; WebP/AVIF are recognised by signature only; the read limit counts only
Worker-invoked reads, so a cold-key scrape is throttled per location while a
warm page is free; storage has no TTL.

## Non-goals

Accounts, deletion, image transformation, multi-tenancy, and per-user quotas.
