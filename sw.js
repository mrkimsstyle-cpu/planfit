'use strict';

/* 서비스워커: 정적 파일 프리캐시 → 오프라인 실행.
 * 파일을 고치면 CACHE_VERSION을 올린다(이전 버전 캐시는 activate에서 삭제).
 * 전략: 캐시 우선 응답 + 뒤에서 네트워크로 갱신(stale-while-revalidate).
 *       온라인이면 고친 파일이 "다음 실행"부터 반영된다. */
const CACHE_PREFIX = 'planfit-proto-';
const CACHE_VERSION = CACHE_PREFIX + 'v0.1.1';

const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json',
  './icon.svg',
  './icon.svg',
];
const ASSET_URLS = ASSETS.map(u => new URL(u, self.location).href);
// 앱 진입점은 './' 하나로 통일한다(manifest start_url, 알림 클릭, 오프라인 폴백 모두 같은 키).
const ROOT_URL = new URL('./', self.location).href;

/* 리다이렉트를 거친 응답(res.redirected === true)을 내비게이션 요청에 그대로 돌려주면
 * 크롬이 차단한다(ERR_FAILED). 일부 호스팅은 /index.html → / 로 리다이렉트하므로,
 * 같은 본문·상태·헤더의 새 Response로 감싸 플래그를 없앤 뒤 캐싱·반환한다. */
function unredirect(res) {
  if (!res || !res.redirected) return Promise.resolve(res);
  return res.blob().then(body => new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers }));
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(cache => Promise.all(ASSET_URLS.map(u =>
        fetch(new Request(u, { cache: 'reload' }))
          .then(res => {
            if (!res || !res.ok) throw new Error('프리캐시 실패: ' + u);
            return unredirect(res);
          })
          .then(res => cache.put(u, res)))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const key = url.origin + url.pathname;          // 쿼리스트링 무시
  const isAsset = ASSET_URLS.indexOf(key) >= 0;
  if (!isAsset && req.mode !== 'navigate') return; // 프리캐시 대상이 아니면 브라우저 기본 동작

  const network = fetch(key, { cache: 'no-cache' }).then(res => {
    const cacheable = isAsset && res && res.ok && res.type === 'basic';   // 감싸면 type이 바뀌므로 먼저 판정
    return unredirect(res).then(out => {
      if (!cacheable) return out;
      const copy = out.clone();
      return caches.open(CACHE_VERSION).then(cache => cache.put(key, copy)).then(() => out, () => out);
    });
  });
  event.waitUntil(network.catch(() => {}));

  event.respondWith(
    caches.open(CACHE_VERSION)
      .then(cache => cache.match(key).then(hit => hit || (req.mode === 'navigate' ? cache.match(ROOT_URL) : undefined)))
      .then(hit => (hit ? unredirect(hit) : network))
      .catch(() => caches.match(ROOT_URL).then(hit => (hit ? unredirect(hit) : Response.error())))
  );
});

// 휴식 종료 알림을 누르면 앱 창으로 돌아온다.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) { if ('focus' in c) return c.focus(); }
      if (self.clients.openWindow) return self.clients.openWindow('./');
    })
  );
});
