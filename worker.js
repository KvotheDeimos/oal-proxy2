const DEFAULT_ORIGIN = 'https://oloralibros.ai.studio';
const FIRESTORE_ORIGIN = 'https://firestore.googleapis.com';
const DRIVE_APPS_SCRIPT_URL =
  'https://script.google.com/macros/s/AKfycbyx9v1MMdwiqENmrFOsioZUsanAtRICqelf0AAZTmgk6PLn-UVgIf3wgIPP9jblpnw/exec';

const STATIC_ALLOWED_CORS_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
  'https://oloralibros.ai.studio',
]);

const CORS_ALLOW_HEADERS =
  'Content-Type, Authorization, X-Admin-Pin, X-Translator-Pass, X-User, X-Requested-With, X-Client-Platform';

const STRIP_REQUEST_HEADERS = [
  'host',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'true-client-ip',
];

const IMMUTABLE_ASSET_RE =
  /^\/assets\/.+\.(js|mjs|css|woff2?|ttf|otf|webp|png|jpe?g|gif|svg|avif|ogg|mp3|m4a|wav)$/i;
const STATIC_ASSET_RE =
  /\.(webp|png|jpe?g|gif|svg|ico|avif|ogg|mp3|m4a|wav|woff2?|ttf|otf|js|mjs|css)$/i;
const NEVER_CACHE_PATHS = new Set([
  '/',
  '/index.html',
  '/sw.js',
  '/registerSW.js',
  '/manifest.webmanifest',
  '/apk-version.json',
  '/live-bundle-manifest.json',
]);

function resolveAllowedOrigin(request, mirrorOrigin) {
  const origin = (request.headers.get('Origin') || '').trim();
  if (!origin) return '';
  if (origin === mirrorOrigin || STATIC_ALLOWED_CORS_ORIGINS.has(origin)) {
    return origin;
  }
  return '';
}

function applyCorsHeaders(headers, request, mirrorOrigin) {
  const allowedOrigin = resolveAllowedOrigin(request, mirrorOrigin);
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Access-Control-Allow-Credentials', 'true');
  } else {
    headers.delete('Access-Control-Allow-Credentials');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
  headers.append('Vary', 'Origin');
}

function isDynamicRoute(pathname) {
  if (NEVER_CACHE_PATHS.has(pathname)) return true;
  if (
    pathname.startsWith('/api/') ||
    pathname === '/api' ||
    pathname === '/drive-sync' ||
    pathname.startsWith('/ws/') ||
    pathname.startsWith('/google.firestore.v1.Firestore/') ||
    pathname.startsWith('/v1/projects/')
  ) {
    return true;
  }
  return false;
}

function stripDomainFromSetCookie(cookieHeader) {
  return cookieHeader.replace(/;\s*domain=[^;]+/gi, '');
}

function rewriteRedirectLocation(locationValue, upstreamOrigin, mirrorOrigin) {
  if (!locationValue) return locationValue;
  try {
    const locUrl = new URL(locationValue, upstreamOrigin);
    if (
      locUrl.origin === upstreamOrigin ||
      locUrl.hostname.endsWith('.ai.studio') ||
      locUrl.hostname.endsWith('.run.app')
    ) {
      return `${mirrorOrigin}${locUrl.pathname}${locUrl.search}${locUrl.hash}`;
    }
    return locationValue;
  } catch {
    return locationValue;
  }
}

export default {
  async fetch(request, env, ctx) {
    const incomingUrl = new URL(request.url);
    const mirrorOrigin = incomingUrl.origin;
    const upstreamOrigin = (env && env.ORIGIN_URL ? String(env.ORIGIN_URL) : DEFAULT_ORIGIN).replace(
      /\/+$/,
      ''
    );
    const upstreamBase = new URL(upstreamOrigin);
    const method = request.method.toUpperCase();
    const pathname = incomingUrl.pathname;

    // 1. Preflight CORS (OPTIONS) respondido directo en Cloudflare
    if (method === 'OPTIONS') {
      const preflightHeaders = new Headers();
      applyCorsHeaders(preflightHeaders, request, mirrorOrigin);
      preflightHeaders.set('Access-Control-Max-Age', '86400');
      return new Response(null, { status: 204, headers: preflightHeaders });
    }

    // 2. Puente /drive-sync hacia Google Apps Script (sin VPN)
    if (pathname === '/drive-sync') {
      const scriptUrl = new URL(DRIVE_APPS_SCRIPT_URL);
      incomingUrl.searchParams.forEach((value, key) => {
        scriptUrl.searchParams.set(key, value);
      });
      const scriptRes = await fetch(scriptUrl.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'follow',
      });
      const outHeaders = new Headers(scriptRes.headers);
      outHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
      applyCorsHeaders(outHeaders, request, mirrorOrigin);
      return new Response(scriptRes.body, {
        status: scriptRes.status,
        statusText: scriptRes.statusText,
        headers: outHeaders,
      });
    }

    // 3. Destino: Firestore sin VPN o servidor principal (Google Cloud / AI Studio)
    const isFirestorePath =
      pathname.startsWith('/google.firestore.v1.Firestore/') ||
      pathname.startsWith('/v1/projects/');

    const targetUrl = isFirestorePath
      ? new URL(`${FIRESTORE_ORIGIN}${pathname}${incomingUrl.search}`)
      : new URL(`${upstreamOrigin}${pathname}${incomingUrl.search}`);

    // 4. Limpiar cabeceras conflictivas y ajustar Host
    const forwardHeaders = new Headers(request.headers);
    for (const h of STRIP_REQUEST_HEADERS) {
      forwardHeaders.delete(h);
    }
    forwardHeaders.set('Host', targetUrl.host);

    // 5. Soporte WebSocket nativo si el cliente solicita Upgrade
    if ((request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
      return fetch(targetUrl.toString(), {
        method,
        headers: forwardHeaders,
      });
    }

    const dynamic = isDynamicRoute(pathname);
    const isImmutableStatic = !dynamic && IMMUTABLE_ASSET_RE.test(pathname);
    const isStaticAsset = !dynamic && STATIC_ASSET_RE.test(pathname);
    const hasBody = method !== 'GET' && method !== 'HEAD';

    // 6. Reenvío en streaming (sin body en GET/HEAD, sin buffering en RAM)
    const fetchInit = {
      method,
      headers: forwardHeaders,
      redirect: 'manual',
      ...(hasBody ? { body: request.body } : {}),
      cf:
        method === 'GET' && isImmutableStatic
          ? { cacheEverything: true, cacheTtl: 31536000 }
          : method === 'GET' && isStaticAsset
          ? { cacheEverything: true, cacheTtl: 86400 }
          : { cacheTtl: 0 },
    };

    const upstreamRes = await fetch(targetUrl.toString(), fetchInit);

    // 7. Copiar cabeceras y limpiar Domain en todas las Set-Cookie
    const responseHeaders = new Headers();
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key.toLowerCase() === 'set-cookie') continue;
      responseHeaders.append(key, value);
    }

    const rawSetCookies =
      typeof upstreamRes.headers.getSetCookie === 'function'
        ? upstreamRes.headers.getSetCookie()
        : [];
    for (const cookieStr of rawSetCookies) {
      responseHeaders.append('Set-Cookie', stripDomainFromSetCookie(cookieStr));
    }

    // 8. Reescribir redirecciones (301/302/303/307/308) hacia el espejo
    if (
      upstreamRes.status === 301 ||
      upstreamRes.status === 302 ||
      upstreamRes.status === 303 ||
      upstreamRes.status === 307 ||
      upstreamRes.status === 308
    ) {
      const loc = responseHeaders.get('Location');
      if (loc) {
        responseHeaders.set(
          'Location',
          rewriteRedirectLocation(loc, upstreamBase.origin, mirrorOrigin)
        );
      }
    }

    // 9. Caché agresiva en estáticos pesados y no-store en API/auth/HTML
    if (dynamic) {
      responseHeaders.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    } else if (upstreamRes.status === 200 && isImmutableStatic) {
      responseHeaders.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (upstreamRes.status === 200 && isStaticAsset) {
      responseHeaders.set('Cache-Control', 'public, max-age=86400');
    }

    applyCorsHeaders(responseHeaders, request, mirrorOrigin);

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: responseHeaders,
    });
  },
};
