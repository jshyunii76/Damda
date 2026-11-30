/* 담다 — 오프라인에서도 열리게. 인터넷이 되면 항상 최신 버전을 먼저 받아온다. */
const CACHE='damda-v8';
const FILES=['./','index.html','manifest.webmanifest?v=6','icon-16.png?v=5','icon-32.png?v=5','icon-48.png?v=5','icon-64.png?v=5','icon-96.png?v=5','icon-128.png?v=5','icon-144.png?v=5','icon-192.png?v=5','icon-256.png?v=5','icon-384.png?v=5','icon-512.png?v=5','icon-maskable-192.png?v=5','icon-maskable-512.png?v=5','apple-touch-icon.png?v=5'];
self.addEventListener('install',e=>{
  e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()));
});
self.addEventListener('activate',e=>{
  e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k))))
    .then(()=>self.clients.claim()));
});
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  /* Gemini·Supabase 등 외부 호출은 건드리지 않음. 로그인 도구(jsdelivr 스크립트)만 오프라인용으로 담아 둔다 */
  if(e.request.method!=='GET'||(u.origin!==location.origin&&u.hostname!=='cdn.jsdelivr.net')) return;
  /* 담다 파일은 브라우저 캐시(최대 10분)를 건너뛰고 서버에 바뀌었는지 매번 확인한다 → 올린 즉시 반영 */
  const req=u.origin===location.origin?new Request(e.request,{cache:'no-cache'}):e.request;
  e.respondWith(
    fetch(req).then(r=>{
      if(r.ok){ const cp=r.clone(); caches.open(CACHE).then(c=>c.put(e.request,cp)); }
      return r;
    }).catch(()=>caches.match(e.request).then(r=>r||(u.origin===location.origin?caches.match('index.html'):Response.error())))
  );
});
