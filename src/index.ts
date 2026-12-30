// src/index.ts
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL, UPLOAD_FIELD_NAME } from './constants';
import {
  FORMAT_MIME_TYPES,
  IMAGE_KEY_PATTERN,
  SUPPORTED_FORMATS_LABEL,
  buildImageKey,
  detectImageFormat,
  isValidImageKey,
} from './image';
import {
  AUTO_LIGHT_THEME,
  THEME_COOKIE,
  getTheme,
  isThemeId,
  type ThemeMode,
} from './themes';
import { renderHome, renderUploadResult, renderViewer } from './ui';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Generates a short, random, URL‑safe identifier.
 * Catbox uses [a-z0-9]{6}; we use 11 characters to make collisions practically impossible
 * (36^11 ≈ 4.2 trillion combinations). Collisions are handled via conditional writes.
 */
function generateId(length = 11): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  // crypto.getRandomValues is cryptographically secure and available in Workers.
  const randomValues = new Uint8Array(length);
  crypto.getRandomValues(randomValues);

  let id = '';
  for (const value of randomValues) {
    id += chars.charAt(value % chars.length);
  }
  return id;
}

/** Parses the `catbox_theme` cookie into a known theme id. */
function readThemeCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== THEME_COOKIE) continue;

    let value: string;
    try {
      value = decodeURIComponent(rest.join('='));
    } catch {
      return null;
    }

    return isThemeId(value) ? value : null;
  }

  return null;
}

/**
 * Maximum size of the multipart envelope: the 10 MiB file plus room for
 * boundaries and part headers. Enforced while the body is read so an
 * oversized request is rejected without first buffering it in the isolate.
 */
const MAX_MULTIPART_BYTES = MAX_UPLOAD_BYTES + 256 * 1024;

const TOO_LARGE_ERROR = `File too large. Maximum size is ${MAX_UPLOAD_LABEL}.`;

type UploadParseResult =
  | { ok: true; file: File }
  | { ok: false; status: 400 | 413 | 415; error: string };

/**
 * Parse the upload form with a hard byte cap.
 *
 * `request.formData()` reads the whole body before the caller can inspect
 * `file.size`, so a large request would be buffered first and only rejected
 * afterwards. The body is piped through a counting stream instead, keeping
 * the memory cost close to the 10 MiB limit even for chunked requests that
 * omit `Content-Length`.
 */
async function parseUpload(request: Request): Promise<UploadParseResult> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    return { ok: false, status: 415, error: 'Expected a multipart/form-data upload.' };
  }

  // Let honest clients fail before any bytes are read.
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_MULTIPART_BYTES) {
    return { ok: false, status: 413, error: TOO_LARGE_ERROR };
  }

  if (!request.body) {
    return { ok: false, status: 400, error: 'Missing request body.' };
  }

  let received = 0;
  let exceeded = false;
  const boundedBody = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > MAX_MULTIPART_BYTES) {
          exceeded = true;
          controller.error(new Error('upload body exceeds limit'));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );

  let formData: FormData;
  try {
    formData = await new Response(boundedBody, {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    return exceeded
      ? { ok: false, status: 413, error: TOO_LARGE_ERROR }
      : { ok: false, status: 400, error: 'Malformed multipart/form-data body.' };
  }

  const file = formData.get(UPLOAD_FIELD_NAME);

  // `FormData.get()` yields a plain string when the client posts a text part
  // under this name instead of a file part, so the value has to be narrowed
  // before it is treated as a file.
  if (!file || typeof file === 'string') {
    return {
      ok: false,
      status: 400,
      error: `No file provided. Use the "${UPLOAD_FIELD_NAME}" field.`,
    };
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    return { ok: false, status: 413, error: TOO_LARGE_ERROR };
  }

  return { ok: true, file };
}


/** Static Catbox logo served when an image key is missing from R2. */
const DEFAULT_IMAGE_PATH = '/default-image.png';

/**
 * Serve the bundled Catbox logo for a missing image key.
 *
 * The logo is a static asset, so the fallback works on a fresh deployment and
 * in local development where R2 is empty.
 */
async function serveDefaultImage(c: Context<{ Bindings: Env }>): Promise<Response> {
  try {
    const assetUrl = new URL(DEFAULT_IMAGE_PATH, c.req.url).toString();
    const asset = await c.env.ASSETS.fetch(assetUrl);

    if (!asset.ok) {
      console.error(
        JSON.stringify({ message: 'default image missing', status: asset.status }),
      );
      return c.text('Not found', 404);
    }

    const headers = new Headers(asset.headers);
    // Short cache: a missing key gets the logo, but a later upload should be
    // able to take over the URL without waiting a year.
    headers.set('Cache-Control', 'public, max-age=300');
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    // Do not let crawlers index a fallback as if it were the missing image.
    headers.set('X-Robots-Tag', 'noindex');

    return new Response(asset.body, { status: 200, headers });
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'default image failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return c.text('Not found', 404);
  }
}

// ---------------------------------------------------------------------------
// App & Middleware
// ---------------------------------------------------------------------------
const app = new Hono<{ Bindings: Env }>();

// Enable CORS for the upload endpoint (public API).
app.use('/upload', cors());

// Security headers for all responses.
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
});

// ---------------------------------------------------------------------------
// Home Endpoint: GET /
// ---------------------------------------------------------------------------
app.get('/', (c) => {
  // ?theme= is a one-shot setter: it stores the choice and redirects to the
  // canonical URL so the cookie stays the single source of truth. `auto`
  // clears the choice and follows the browser's color-scheme preference.
  const requestedTheme = c.req.query('theme');
  if (requestedTheme === 'auto') {
    c.header('Set-Cookie', `${THEME_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`);
    return c.redirect('/', 302);
  }
  if (isThemeId(requestedTheme)) {
    c.header('Set-Cookie', `${THEME_COOKIE}=${requestedTheme}; Path=/; Max-Age=31536000; SameSite=Lax`);
    return c.redirect('/', 302);
  }

  const cookieTheme = readThemeCookie(c.req.header('cookie'));
  const themeMode: ThemeMode = cookieTheme ? 'manual' : 'auto';
  const theme = getTheme(cookieTheme ?? AUTO_LIGHT_THEME);
  const html = renderHome({
    theme,
    origin: new URL(c.req.url).origin,
    themeMode,
  });

  const headers: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
    // The rendered page varies by theme cookie, so it must not be stored by
    // intermediary caches (Workers Caching is enabled for this Worker).
    'Cache-Control': 'no-store',
    'Content-Security-Policy': [
      "default-src 'self'",
      "style-src 'self' https://cdn.jsdelivr.net",
      "script-src 'self'",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  };

  return new Response(html, { headers });
});

// ---------------------------------------------------------------------------
// Upload Endpoint: POST /upload
// ---------------------------------------------------------------------------
const UPLOAD_TOKEN_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

async function retryImageId(token: string, bytes: ArrayBuffer): Promise<string> {
  // Scope each token to the actual bytes, not a multipart boundary or a name.
  const payloadHash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const tokenBytes = new TextEncoder().encode(token.toLowerCase());
  const input = new Uint8Array(tokenBytes.length + payloadHash.length);
  input.set(tokenBytes);
  input.set(payloadHash, tokenBytes.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return Array.from(hash.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

app.post('/upload', async (c) => {
  // Anonymous uploads are rate limited per client. The binding is
  // approximate and per Cloudflare location. A zone WAF rule can reject
  // traffic before it reaches the Worker, but is not a global quota.
  const rateLimitKey = c.req.header('cf-connecting-ip') ?? 'unknown';
  const { success } = await c.env.UPLOAD_RATE_LIMITER.limit({ key: rateLimitKey });
  if (!success) {
    c.header('Retry-After', '60');
    console.warn(JSON.stringify({ message: 'upload rate limited' }));
    return c.json({ error: 'Too many uploads. Please try again shortly.' }, 429);
  }

  try {
    const uploadToken = c.req.header('x-catbox-upload-token');
    if (uploadToken !== undefined && !UPLOAD_TOKEN_PATTERN.test(uploadToken)) {
      return c.json({ error: 'X-Catbox-Upload-Token must be a version 4 UUID.' }, 400);
    }
    const parsed = await parseUpload(c.req.raw);
    if (!parsed.ok) {
      return c.json({ error: parsed.error }, parsed.status);
    }

    const { file } = parsed;

    // 1. Sniff the real image format from the magic bytes. The browser
    //    supplied MIME type is only a hint: a file can be renamed to .png or
    //    claim image/png while actually holding something else entirely.
    // parseUpload already enforces the file size limit. JPEG and GIF metadata
    // can move the first frame beyond a fixed-size prefix.
    const bytes = await file.arrayBuffer();
    const format = detectImageFormat(new Uint8Array(bytes));

    if (!format) {
      return c.json(
        {
          error: `That file is not a valid ${SUPPORTED_FORMATS_LABEL} image.`,
        },
        415,
      );
    }

    const contentType = FORMAT_MIME_TYPES[format];
    const retryId = uploadToken ? await retryImageId(uploadToken, bytes) : null;
    const maxAttempts = retryId ? 1 : 5;

    // 3. Store in R2 with atomic create-only: onlyIf.etagDoesNotMatch='*'
    //    ensures nothing with this key exists. R2 returns null on failure
    //    rather than throwing, so we check the result and retry.
    let key = '';
    let stored = false;
    let replay = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      key = buildImageKey(retryId ?? generateId(11), format);
      const result = await c.env.IMAGES.put(
        key,
        file.stream(),
        {
          httpMetadata: {
            contentType,
            cacheControl: 'public, max-age=31536000, immutable',
          },
          onlyIf: { etagDoesNotMatch: '*' },
        },
      );
      // result is truthy (R2Object) on success, null on precondition failure
      if (result) {
        stored = true;
        break;
      }
      if (retryId) {
        // A retry with the same token and bytes already reached storage.
        replay = true;
      }
    }
    if (!stored && !replay) {
      return c.json(
        {
          error: 'Upload failed. Too many key collisions — please try again.',
        },
        503,
      );
    }

    // 4. Build the public URL.
    const url = new URL(c.req.url);
    const publicUrl = `${url.origin}/${key}`;

    console.log(
      JSON.stringify({
        message: replay ? 'upload replayed' : 'image uploaded',
        key,
        bytes: file.size,
        contentType,
        format,
      }),
    );

    // 5. Return the URL. Browsers posting a plain form get HTML back,
    //    API clients get JSON.
    const accepts = c.req.header('accept') ?? '';
    const status = replay ? 200 : 201;
    if (accepts.includes('text/html')) {
      const cookieTheme = readThemeCookie(c.req.header('cookie'));
      const themeMode: ThemeMode = cookieTheme ? 'manual' : 'auto';
      const theme = getTheme(cookieTheme ?? AUTO_LIGHT_THEME);
      return new Response(renderUploadResult(publicUrl, file.name, theme, themeMode), {
        status,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': [
            "default-src 'self'",
            "style-src 'self' https://cdn.jsdelivr.net",
            "script-src 'self'",
            "img-src 'self' data: blob:",
            "base-uri 'none'",
            "form-action 'self'",
            "frame-ancestors 'none'",
          ].join('; '),
        },
      });
    }

    return c.json({ url: publicUrl, name: file.name }, status);
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'upload failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return c.json({ error: 'Internal server error.' }, 500);
  }
});

/**
 * Render the HTML response for the full-screen viewer. The viewer does not
 * touch R2: it loads the image through `/:filename`, so a missing canonical
 * key still shows the bundled fallback logo.
 */
function serveViewer(c: Context<{ Bindings: Env }>, filename: string): Response {
  if (!isValidImageKey(filename)) {
    return c.text('Not found', 404);
  }

  return new Response(renderViewer({ filename }), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // The viewer depends only on the immutable key in the URL.
      'Cache-Control': 'public, max-age=3600',
      'X-Robots-Tag': 'noindex',
      'Content-Security-Policy': [
        "default-src 'self'",
        "style-src 'self'",
        "script-src 'self'",
        "img-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
    },
  });
}

// ---------------------------------------------------------------------------
// Viewer Endpoint: GET /view/:filename
// ---------------------------------------------------------------------------
app.get('/view/:filename', (c) => serveViewer(c, c.req.param('filename')));

// ---------------------------------------------------------------------------
// Serve Endpoint: GET /:filename
// ---------------------------------------------------------------------------
app.get('/:filename', async (c) => {
  const filename = c.req.param('filename');

  // `?view` is a shortcut from an existing image link to the full-screen
  // viewer. It answers with HTML and never reaches R2.
  if (c.req.query('view') !== undefined) {
    return serveViewer(c, filename);
  }

  // A cold key reaches R2, so anonymous reads are throttled per client to keep
  // scraping from burning the Class B budget. Cached images never run this code,
  // so repeated views cost nothing. The binding is approximate and per
  // location, and must not take image delivery down: fail open if it throws.
  try {
    const { success } = await c.env.READ_RATE_LIMITER.limit({
      key: c.req.header('cf-connecting-ip') ?? 'unknown',
    });
    if (!success) {
      c.header('Retry-After', '60');
      console.warn(JSON.stringify({ message: 'read rate limited' }));
      return c.text('Too many requests. Please try again shortly.', 429);
    }
  } catch (err) {
    console.warn(
      JSON.stringify({
        message: 'read rate limiter failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  // Accept the exact old key so URLs issued by the broken uploader still work.
  if (!isValidImageKey(filename)) {
    return c.text('Not found', 404);
  }

  const canonical = IMAGE_KEY_PATTERN.test(filename);

  try {
    const object = await c.env.IMAGES.get(filename);
    if (!object) {
      // Preserve the logo for canonical misses and the 404 for other paths.
      return canonical ? serveDefaultImage(c) : c.text('Not found', 404);
    }

    // Stream the object back with appropriate headers.
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    // Aggressive caching for immutable images.
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    // Uploaded files are user supplied. Sandboxing them means an uploaded
    // SVG cannot run scripts or load external resources when opened directly.
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin');

    return new Response(object.body, { headers });
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'serve failed',
        filename,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return c.text('Internal server error', 500);
  }
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------
export default app;
