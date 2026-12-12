const DEFAULT_MAINTENANCE_URL =
  "https://rmt-maintenance.netlify.app/";

const THANK_YOU_URL =
  "https://rmt-maintenance.netlify.app/thanks.html";

const PRELOAD_PARAMETER = "__rmt_preloaded";
const HEALTH_CHECK_PARAMETER = "__rmt_health_check";
const MAINTENANCE_PARAMETER = "__rmt_maintenance";
const PRELOADER_SESSION_COOKIE = "rmt_preloader_seen";

const ORIGIN_ERROR_STATUSES = new Set([
  500, 502, 503, 504,
  520, 521, 522, 523, 524, 525, 526, 527
]);

const HEALTH_CHECK_TIMEOUT_MS = 350;
const MAINTENANCE_TIMEOUT_MS = 500;

const FALLBACK_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Maintenance</title>
</head>
<body>
  <main>
    <h1>We’ll be back shortly</h1>
    <p>This learning service is temporarily unavailable. Please try again shortly.</p>
  </main>
</body>
</html>`;

function isDocumentRequest(request) {
  return (
    request.method === "GET" &&
    request.headers.get("Accept")?.includes("text/html")
  );
}

function hasCookie(request, name) {
  return request.headers
    .get("Cookie")
    ?.split(";")
    .some((item) => item.trim().startsWith(`${name}=`)) ?? false;
}

function cookie(name, value) {
  return [
    `${name}=${value}`,
    "Path=/",
    "Secure",
    "SameSite=Lax"
  ].join("; ");
}

function preloaderResponse(url) {
  const destination = new URL(url);
  destination.searchParams.set(PRELOAD_PARAMETER, "1");

  const healthCheckUrl = new URL(url);
  healthCheckUrl.searchParams.set(HEALTH_CHECK_PARAMETER, "1");

  const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>Loading…</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body { min-height: 100vh; margin: 0; display: grid; place-items: center; background: #fff; color: #1d2125; font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    main { display: grid; justify-items: center; gap: 1rem; padding: 2rem; text-align: center; }
    .spinner { width: 52px; height: 52px; border: 5px solid #cfe2f2; border-top-color: #0f6cbf; border-radius: 50%; animation: spin .8s linear infinite; }
    p { margin: 0; color: #6a737b; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 2s; } }
  </style>
</head>
<body>
  <main aria-live="polite">
    <span class="spinner" aria-hidden="true"></span>
    <p>Loading the learning portal…</p>
  </main>
  <script>
    const destination = ${JSON.stringify(destination.href)};
    const healthCheckUrl = ${JSON.stringify(healthCheckUrl.href)};
    const controller = new AbortController();
    let redirected = false;

    function continueToDestination(originAvailable) {
      if (redirected) return;

      redirected = true;
      clearTimeout(watchdog);

      const next = new URL(destination);

      if (!originAvailable) {
        next.searchParams.set(
          ${JSON.stringify(MAINTENANCE_PARAMETER)},
          "1"
        );
      }

      location.replace(next);
    }

    const watchdog = setTimeout(() => {
      controller.abort();
      continueToDestination(false);
    }, 500);

    fetch(healthCheckUrl, {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal
    })
      .then((response) => response.json())
      .then(({ originAvailable }) => continueToDestination(originAvailable))
      .catch(() => continueToDestination(false));
  </script>
</body>
</html>`;

  return new Response(page, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "Set-Cookie": cookie(PRELOADER_SESSION_COOKIE, "1")
    }
  });
}

async function probeOrigin(url) {
  const probeUrl = new URL(url);
  probeUrl.pathname = "/favicon.ico";
  probeUrl.search = "";
  probeUrl.hash = "";

  const controller = new AbortController();
  let timer;

  const probePromise = fetch(
    new Request(probeUrl, { method: "HEAD" }),
    { signal: controller.signal }
  );

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Origin health check timed out"));
    }, HEALTH_CHECK_TIMEOUT_MS);
  });

  try {
    const response = await Promise.race([probePromise, timeoutPromise]);
    response.body?.cancel();

    // 4xx, including a missing favicon, still proves the web server responded.
    return !ORIGIN_ERROR_STATUSES.has(response.status);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/*
 * This timeout is only for retrieving the separate Netlify page.
 * Moodle document responses are streamed without a Worker timeout.
 */
async function fetchPageWithTimeout(resource, options, timeoutMs) {
  const controller = new AbortController();
  let timer;

  const pagePromise = fetch(resource, {
    ...options,
    signal: controller.signal
  }).then(async (response) => {
    const bodylessStatus = [204, 205, 304].includes(response.status);
    const body = bodylessStatus ? null : await response.text();
    const headers = new Headers(response.headers);

    headers.delete("Content-Length");
    headers.delete("Content-Encoding");
    headers.delete("Transfer-Encoding");

    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  });

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Maintenance page request timed out"));
    }, timeoutMs);
  });

  try {
    return await Promise.race([pagePromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

async function healthCheckResponse(url) {
  const originAvailable = await probeOrigin(url);

  return Response.json(
    { originAvailable },
    { headers: { "Cache-Control": "no-store" } }
  );
}

async function maintenanceResponse(
  pageUrl = DEFAULT_MAINTENANCE_URL,
  status = 503
) {
  try {
    const page = await fetchPageWithTimeout(
      pageUrl,
      {
        headers: { Accept: "text/html" },
        cf: {
          cacheTtl: 0,
          cacheEverything: false
        }
      },
      MAINTENANCE_TIMEOUT_MS
    );

    if (page.ok) {
      // Remove Netlify's injected HUD script. Its relative URL would otherwise
      // resolve on the Moodle hostname and cause a 522 request.
      const html = (await page.text()).replace(
        /<script\b[^>]*\bsrc=["']\/\.netlify\/scripts\/hud(?:\?[^"']*)?["'][^>]*>\s*<\/script\s*>/gi,
        ""
      );

      const headers = new Headers(page.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      headers.set("X-Robots-Tag", "noindex, nofollow");
      headers.set(
        "Referrer-Policy",
        "strict-origin-when-cross-origin"
      );

      headers.delete("Content-Length");
      headers.delete("Content-Encoding");
      headers.delete("Transfer-Encoding");

      if (status === 503) {
        headers.set("Retry-After", "3600");
      }

      return new Response(html, { status, headers });
    }
  } catch {
    // Use the embedded fallback if Netlify is unavailable or too slow.
  }

  return new Response(FALLBACK_PAGE, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      ...(status === 503 ? { "Retry-After": "3600" } : {})
    }
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);

    // FormSubmit's thank-you page is hosted separately from Moodle.
    if (
      request.method === "GET" &&
      url.pathname === "/thanks.html"
    ) {
      return maintenanceResponse(THANK_YOU_URL, 200);
    }

    // The preloader health request must be handled before the non-document bypass.
    if (url.searchParams.get(HEALTH_CHECK_PARAMETER) === "1") {
      url.searchParams.delete(HEALTH_CHECK_PARAMETER);
      return healthCheckResponse(url);
    }

    /*
     * Moodle POSTs, imports, uploads, AJAX, web services, assets,
     * and downloads pass through unchanged.
     */
    if (!isDocumentRequest(request)) {
      return fetch(request);
    }

    const hasPreloaderMarker =
      url.searchParams.get(PRELOAD_PARAMETER) === "1";

    const hasSeenPreloader =
      hasCookie(request, PRELOADER_SESSION_COOKIE);

    const showMaintenance =
      url.searchParams.get(MAINTENANCE_PARAMETER) === "1";

    if (showMaintenance) {
      return maintenanceResponse();
    }

    // Show the preloader once per browser session.
    if (!hasPreloaderMarker && !hasSeenPreloader) {
      return preloaderResponse(url);
    }

    // Remove Worker-only parameters before forwarding to Moodle.
    url.searchParams.delete(PRELOAD_PARAMETER);
    url.searchParams.delete(MAINTENANCE_PARAMETER);

    /*
     * On later document navigations, probe the server first as well.
     * A reachable server's actual Moodle response is then streamed without
     * a timeout, so slow live pages are not replaced by maintenance.
     */
    if (!hasPreloaderMarker) {
      const originAvailable = await probeOrigin(url);

      if (!originAvailable) {
        return maintenanceResponse();
      }
    }

    try {
      const originResponse = await fetch(new Request(url, request));

      if (ORIGIN_ERROR_STATUSES.has(originResponse.status)) {
        originResponse.body?.cancel();
        return maintenanceResponse();
      }

      return originResponse;
    } catch {
      return maintenanceResponse();
    }
  }
};
