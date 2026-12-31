/* Raincoat Personal Feed — Lightweight App Shell Service Worker
 * Uses scope-relative URLs so both root (/) and subpath (/pfeed/) deployments work.
 * Strictly skips /api/*, /v1/*, /healthz (root or subpath), authenticated requests, and cross-origin APIs.
 */
const CACHE_NAME = "raincoat-pfeed-shell-v2";
const SHELL_INDEX_URL = "./index.html";
const SHELL_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

function shouldBypass(request) {
  if (request.method !== "GET") return true;
  if (
    request.headers.has("authorization") ||
    request.headers.has("x-pfeed-token")
  ) {
    return true;
  }
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return true;
  }
  if (url.origin !== self.location.origin) return true;
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname === "/api" ||
    url.pathname.includes("/api/") ||
    url.pathname.endsWith("/api") ||
    url.pathname.startsWith("/v1/") ||
    url.pathname === "/v1" ||
    url.pathname.includes("/v1/") ||
    url.pathname.endsWith("/v1") ||
    url.pathname === "/healthz" ||
    url.pathname.endsWith("/healthz")
  ) {
    return true;
  }
  return false;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => undefined))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (shouldBypass(request)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(SHELL_INDEX_URL, copy));
          }
          return response;
        })
        .catch(() => caches.match(SHELL_INDEX_URL).then((hit) => hit || Response.error())),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok && response.type === "basic") {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached || Response.error());
      return cached || network;
    }),
  );
});
