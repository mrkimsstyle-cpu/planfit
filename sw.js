'use strict';

/* 서비스워커: 정적 파일 프리캐시 → 오프라인 실행.
 * 파일을 고치면 CACHE_VERSION을 올린다(이전 버전 캐시는 activate에서 삭제).
 * 전략: 캐시 우선 응답 + 뒤에서 네트워크로 갱신(stale-while-revalidate).
 *       온라인이면 고친 파일이 "다음 실행"부터 반영된다.
 * 예외: 자세 이미지(외부)와 운동 영상(./videos/*.mp4.b64)은 별도 캐시에 런타임 캐시한다(아래 IMAGE_CACHE, VIDEO_CACHE). */
const CACHE_PREFIX = 'planfit-proto-';
const CACHE_VERSION = CACHE_PREFIX + 'v0.4.1';

/* 자세 이미지(free-exercise-db, raw.githubusercontent.com) 런타임 캐시.
 * 앱 버전과 무관하게 유지한다: CACHE_VERSION을 올려도 activate에서 지우지 않는다(다시 받지 않게).
 * 이미지 주소 체계가 바뀌면 이 이름의 숫자를 올리고 activate의 예외도 함께 본다. */
const IMAGE_CACHE = CACHE_PREFIX + 'images-v1';
const IMAGE_ORIGIN = 'https://raw.githubusercontent.com';
const IMAGE_PATH = '/yuhonas/free-exercise-db/main/exercises/';

/* 운동 영상 런타임 캐시. 영상은 base64 텍스트(./videos/*.mp4.b64)로 배포되고, 앱이 fetch로 받아 디코딩해 재생한다(app.js hydrateGuideVideos).
 * 프리캐시하지 않고, 한 번 본 영상의 .b64만 저장해 오프라인에서도 나오게 한다.
 * 이미지 캐시처럼 앱 버전과 무관하게 유지한다(CACHE_VERSION을 올려도 activate에서 지우지 않는다).
 * 캐시 우선이라, 같은 이름으로 영상 내용을 바꾸면 이 이름의 숫자를 올려야 기기에 반영된다(예전 캐시는 activate에서 삭제).
 * v2: .mp4를 직접 받던 v1 캐시를 버리고 .mp4.b64만 저장한다. */
const VIDEO_CACHE = CACHE_PREFIX + 'videos-v2';
const VIDEO_PATH = new URL('./videos/', self.location).pathname;
const VIDEO_RE = /\.mp4\.b64$/;

const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json',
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
      .then(keys => Promise.all(keys.filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_VERSION && k !== IMAGE_CACHE && k !== VIDEO_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* 자세 이미지: 캐시 우선, 없으면 네트워크로 받아 캐시에 넣고 반환. 실패는 그대로 실패(앱이 이미지를 숨긴다).
 * <img>의 요청은 no-cors라 그대로 fetch하면 opaque 응답(ok=false, 크기 불명)이 온다.
 * raw.githubusercontent.com은 CORS를 허용하므로 cors 요청을 새로 만들어 상태를 볼 수 있는 응답을 받고,
 * res.ok인 것만 캐시한다(404·오류 응답·opaque는 캐시하지 않는다). */
function imageResponse(event, href) {
  const fromNetwork = cache => fetch(new Request(href, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' })).then(res => {
    if (cache && res && res.ok && res.type !== 'opaque') {
      const copy = res.clone();
      event.waitUntil(cache.put(href, copy).catch(() => {}));   // 저장 실패(용량 등)는 무시
    }
    return res;
  });
  return caches.open(IMAGE_CACHE).then(
    cache => cache.match(href).then(hit => hit || fromNetwork(cache), () => fromNetwork(cache)),
    () => fromNetwork(null)                                      // 캐시를 못 열어도 네트워크로는 보여 준다
  );
}

/* 운동 영상(.mp4.b64): 캐시 우선, 없으면 네트워크로 받아 캐시에 넣고 반환. 실패는 그대로 실패(앱이 자세 이미지로 바꾼다).
 * 앱이 fetch로 텍스트 전체를 받는 요청이라 구간(Range) 처리가 필요 없다(예전 .mp4 방식의 206 잘라 주기는 없앴다).
 * 200 정상 응답만 캐시한다(404·오류는 캐시하지 않는다). 쿼리스트링은 무시한다(같은 캐시 키). */
function videoResponse(event, href) {
  const fromNetwork = cache => fetch(href).then(res => {
    if (cache && res && res.status === 200 && res.type === 'basic') {
      const copy = res.clone();
      event.waitUntil(cache.put(href, copy).catch(() => {}));   // 저장 실패(용량 등)는 무시
    }
    return res;
  });
  return caches.open(VIDEO_CACHE).then(
    cache => cache.match(href).then(hit => hit || fromNetwork(cache), () => fromNetwork(cache)),
    () => fromNetwork(null)                                      // 캐시를 못 열어도 네트워크로는 보여 준다
  );
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === IMAGE_ORIGIN && url.pathname.indexOf(IMAGE_PATH) === 0) {
    event.respondWith(imageResponse(event, url.origin + url.pathname));
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf(VIDEO_PATH) === 0 && VIDEO_RE.test(url.pathname)) {
    event.respondWith(videoResponse(event, url.origin + url.pathname));
    return;
  }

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
