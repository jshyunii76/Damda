// HY-ON(한양대 Canvas) 연동 함수
// - login : 한양인 아이디·비밀번호로 한 번 로그인해 Canvas 액세스 토큰('담다')을 만들어 돌려준다.
//           비밀번호는 이 요청을 처리하는 동안 메모리에만 있고, 저장하거나 기록(로그)하지 않는다.
//           로그인 세션은 토큰을 만든 뒤 바로 로그아웃한다.
// - sync  : 토큰으로 과목·과제·공지·강의자료실 목록을 읽어 온다. 토큰도 저장하지 않는다.
// - revoke: 토큰을 폐기한다.
// 담다에 로그인한 사람만 부를 수 있다.
// 학교 서버에는 아래 SAFE 목록에 있는 요청만 보낸다. 읽기(GET) 말고는 로그인·토큰 만들기·로그아웃·
// 토큰 폐기·강의자료실 열기에 꼭 필요한 요청뿐이고, 제출·글쓰기·수정·삭제 같은 요청은 보내기 전에 막는다.

const LMS = 'https://learning.hanyang.ac.kr';
const API = 'https://api.hanyang.ac.kr';
const ORIGINS = ['https://jshyunii76.github.io'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const TOKEN_DAYS = 120;

class Fail extends Error {
  constructor(public code: string, public msg: string | null = null) { super(code); }
}

/* ---------- 학교 서버로 보내도 되는 요청 ---------- */
const HOSTS = new Set(['learning.hanyang.ac.kr', 'api.hanyang.ac.kr', 'hy-mooc.hanyang.ac.kr']);
const SAFE: [string, string, RegExp][] = [
  ['GET', '*', /^\//],                                           // 읽기, 로그인 화면 이동
  ['POST', 'api.hanyang.ac.kr', /^\/oauth\/login_submit\.json$/],   // 한양인 로그인
  ['POST', 'learning.hanyang.ac.kr', /^\/login\/canvas$/],          // Canvas 로그인
  ['POST', 'learning.hanyang.ac.kr', /^\/profile\/tokens$/],        // '담다' 토큰 만들기
  ['POST', 'learning.hanyang.ac.kr', /^\/logout$/],                 // 로그인 세션 끝내기
  ['POST', 'learning.hanyang.ac.kr', /^\/learningx\/lti\/[a-z_]+$/],   // 강의자료실 열기(LTI)
  ['DELETE', 'learning.hanyang.ac.kr', /^\/login\/oauth2\/token$/],  // 토큰 폐기
];
function safeFetch(url: string, init: RequestInit = {}) {
  const u = new URL(url), m = (init.method || 'GET').toUpperCase();
  const ok = u.protocol === 'https:' && HOSTS.has(u.hostname) && !u.username && !u.password &&
    SAFE.some(([mm, h, re]) => mm === m && (h === '*' || h === u.hostname) && re.test(u.pathname));
  if (!ok) throw new Fail('flow');
  return fetch(url, { ...init, method: m });
}

/* ---------- 쿠키 (요청 하나 안에서만 쓰고 버린다) ---------- */
class Jar {
  c = new Map<string, Map<string, string>>();
  take(url: string, res: Response) {
    const host = new URL(url).hostname;
    for (const sc of res.headers.getSetCookie()) {
      const [nv, ...attrs] = sc.split(';');
      const i = nv.indexOf('=');
      if (i < 1) continue;
      const name = nv.slice(0, i).trim(), val = nv.slice(i + 1).trim();
      let dom = host;
      for (const a of attrs) {
        const [k, v] = a.trim().split('=');
        if (k && k.toLowerCase() === 'domain' && v) dom = v.replace(/^\./, '').toLowerCase();
      }
      let m = this.c.get(dom);
      if (!m) this.c.set(dom, m = new Map());
      const gone = attrs.some(a => /^\s*max-age=0\b/i.test(a)) || attrs.some(a => /^\s*expires=.*1970/i.test(a));
      if (gone || val === '') m.delete(name); else m.set(name, val);
    }
  }
  header(url: string) {
    const h = new URL(url).hostname, out: string[] = [];
    for (const [d, m] of this.c) if (h === d || h.endsWith('.' + d)) for (const [n, v] of m) out.push(n + '=' + v);
    return out.join('; ');
  }
  get(name: string) {
    for (const m of this.c.values()) if (m.has(name)) return m.get(name)!;
    return null;
  }
}

async function hit(jar: Jar, url: string, o: { method?: string; body?: BodyInit; headers?: Record<string, string> } = {}) {
  const h = new Headers({ 'User-Agent': UA, ...(o.headers || {}) });
  const ck = jar.header(url);
  if (ck) h.set('Cookie', ck);
  const res = await safeFetch(url, { method: o.method || 'GET', body: o.body, headers: h, redirect: 'manual', signal: AbortSignal.timeout(12000) });
  jar.take(url, res);
  return res;
}

/* 리다이렉트를 따라간다. 해시로 토큰을 넘기는 콜백은 그 페이지의 스크립트처럼 ?atok= 로 바꿔 연다 */
async function follow(jar: Jar, url: string) {
  for (let i = 0; i < 15; i++) {
    const res = await hit(jar, url);
    const loc = res.headers.get('Location');
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel();
      const nx = new URL(loc, url);
      const raw = nx.hash.slice(1).match(/(?:^|&)access_token=([^&]*)/);
      if (nx.pathname.endsWith('/oauthcallback.php') && raw) url = nx.origin + nx.pathname + '?atok=' + raw[1];
      else { nx.hash = ''; url = nx.href; }
      continue;
    }
    return { res, url, text: await res.text() };
  }
  throw new Fail('flow');
}

/* ---------- RSA (학교 로그인 화면이 쓰는 방식 그대로: PKCS#1 v1.5) ---------- */
const big = (u: Uint8Array) => { let h = ''; for (const x of u) h += x.toString(16).padStart(2, '0'); return BigInt('0x' + (h || '0')); };
const bytes = (n: bigint, k: number) => { const h = n.toString(16).padStart(k * 2, '0'); const u = new Uint8Array(k); for (let i = 0; i < k; i++) u[i] = parseInt(h.substr(i * 2, 2), 16); return u; };
function modPow(b: bigint, e: bigint, m: bigint) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; }
const lenOf = (n: bigint) => (n.toString(2).length + 7) >> 3;
const b64bytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/* 한양인 로그인: 글자를 base64로 바꾼 뒤 50자씩 공개키로 암호화해 16진수로 잇는다 (enc_core.js의 fnRSAEnc) */
function rsaEnc(text: string, modHex: string) {
  const n = BigInt('0x' + modHex), k = lenOf(n), te = new TextEncoder();
  let b = ''; for (const x of te.encode(text)) b += String.fromCharCode(x);
  const s = btoa(b);
  let out = '';
  for (let i = 0; i < s.length; i += 50) {
    const m = te.encode(s.slice(i, i + 50));
    const em = new Uint8Array(k);
    em[1] = 2;
    for (let j = 2; j < k - m.length - 1; j++) { let x = 0; while (!x) x = crypto.getRandomValues(new Uint8Array(1))[0]; em[j] = x; }
    em.set(m, k - m.length);
    out += modPow(big(em), 65537n, n).toString(16).padStart(k * 2, '0');
  }
  return out;
}

/* Canvas 로그인 화면: 같이 내려준 개인키로 암호문을 푼다 (login-cryption.js의 JSEncrypt.decrypt) */
function rsaDec(ctB64: string, pem: string) {
  const der = b64bytes(pem.replace(/\\n/g, '').replace(/-----[^-]+-----|\s/g, ''));
  const rd = (b: Uint8Array, i: number) => {
    let l = b[i + 1]; i += 2;
    if (l & 0x80) { const n = l & 0x7f; l = 0; for (let j = 0; j < n; j++) l = l * 256 + b[i + j]; i += n; }
    return { v: b.subarray(i, i + l), next: i + l };
  };
  const seq = rd(der, 0).v, ints: bigint[] = [];
  for (let i = 0; i < seq.length && ints.length < 4;) { const r = rd(seq, i); ints.push(big(r.v)); i = r.next; }
  const n = ints[1], d = ints[3], k = lenOf(n);
  const em = bytes(modPow(big(b64bytes(ctB64)), d, n), k);
  const z = em.indexOf(0, 2);
  if (em[0] !== 0 || em[1] !== 2 || z < 10) throw new Fail('flow');
  return new TextDecoder().decode(em.subarray(z + 1));
}

const unesc = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const form = { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' };

/* ---------- 로그인 → 토큰 ---------- */
async function login(id: string, pw: string) {
  const jar = new Jar();
  await follow(jar, LMS + '/login');                      // Canvas → LearningX SSO → 한양인 로그인 화면
  const pk = (await (await hit(jar, API + '/oauth/public_token.json?t=mobile')).text()).replace(/"|<[^>]+>/g, '').trim();
  const [nm, mod] = pk.split('|');
  if (!nm || !/^[0-9A-Fa-f]{64,}$/.test(mod || '')) throw new Fail('flow');

  const res = await hit(jar, API + '/oauth/login_submit.json', {
    method: 'POST',
    headers: { ...form, 'X-Requested-With': 'XMLHttpRequest', Origin: API, Referer: API + '/oauth/login' },
    body: new URLSearchParams({ _userId: rsaEnc(id, mod), _password: rsaEnc(pw, mod), identck: nm, sinbun: '' }),
  });
  let j: { code?: string | number; msg?: string; url?: string };
  try { j = await res.json(); } catch { throw new Fail('flow'); }
  const code = String(j.code ?? '');
  if (code === '503') throw new Fail('locked', j.msg || null);
  /* 504는 '비밀번호를 오래 안 바꿨다'는 안내 — 학교 화면도 안내만 띄우고 그대로 넘어간다 */
  if (code !== '200' && code !== '504') throw new Fail('badpw', j.msg || null);
  if (!j.url) throw new Fail('flow');

  const pg = await follow(jar, new URL(j.url, API).href);  // → LearningX가 주는 Canvas 로그인 화면
  const cr = pg.text.match(/loginCryption\("([^"]+)",\s*"([^"]+)"\)/);
  const ft = pg.text.match(/<form\b[^>]*id="login_form"[^>]*>([\s\S]*?)<\/form>/);
  const act = ft && ft[0].match(/action="([^"]+)"/);
  if (!cr || !ft || !act) throw new Fail('flow');
  const f = new URLSearchParams();
  for (const m of ft[1].matchAll(/<input\b[^>]*>/g)) {
    const n = m[0].match(/name="([^"]+)"/), v = m[0].match(/value="([^"]*)"/);
    if (n) f.set(unesc(n[1]), unesc(v ? v[1] : ''));
  }
  f.set('pseudonym_session[password]', rsaDec(cr[1], cr[2]));
  const ck = jar.get('_csrf_token');
  if (ck) f.set('authenticity_token', decodeURIComponent(ck));
  const done = await hit(jar, unesc(act[1]), { method: 'POST', headers: { ...form, Origin: LMS, Referer: pg.url }, body: f });
  await done.body?.cancel();
  if (!(done.status >= 300 && done.status < 400 && /login_success/.test(done.headers.get('Location') || ''))) throw new Fail('flow');

  const csrf = decodeURIComponent(jar.get('_csrf_token') || '');
  const exp = new Date(Date.now() + TOKEN_DAYS * 864e5).toISOString();
  const tr = await hit(jar, LMS + '/profile/tokens', {
    method: 'POST',
    headers: { ...form, 'X-CSRF-Token': csrf, Accept: 'application/json', Origin: LMS, Referer: LMS + '/profile/settings' },
    body: new URLSearchParams({ 'access_token[purpose]': '담다', 'access_token[expires_at]': exp, authenticity_token: csrf }),
  });
  const tj = await tr.json().catch(() => ({}));
  const token: string | undefined = tj.visible_token;
  try {   /* 로그인 세션은 바로 끝낸다 */
    const c2 = decodeURIComponent(jar.get('_csrf_token') || csrf);
    const o = await hit(jar, LMS + '/logout', { method: 'POST', headers: { ...form, Origin: LMS, Referer: LMS + '/' }, body: new URLSearchParams({ _method: 'delete', authenticity_token: c2 }) });
    await o.body?.cancel();
  } catch { /* 로그아웃은 실패해도 토큰은 쓸 수 있다 */ }
  if (!token) throw new Fail('flow');
  return { token, expires_at: tj.expires_at || exp };
}

/* ---------- 토큰으로 읽기 ---------- */
async function capi(token: string, path: string, all = false) {
  let url: string | null = LMS + '/api/v1' + path;
  const out: unknown[] = [];
  for (let p = 0; url && p < 6; p++) {
    const r = await safeFetch(url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'User-Agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(12000) });
    if (r.status === 401) { await r.body?.cancel(); throw new Fail('token'); }
    if (!r.ok) { await r.body?.cancel(); return all ? out : null; }
    const j = await r.json();
    if (!all) return j;
    if (Array.isArray(j)) out.push(...j);
    const next = (r.headers.get('Link') || '').split(',').find(x => /rel="next"/.test(x));
    url = next ? (next.match(/<([^>]+)>/) || [])[1] || null : null;
    if (url && !url.startsWith(LMS + '/')) url = null;
  }
  return out;
}

const plain = (h: string) => unesc(String(h || '').replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n').replace(/<[^>]+>/g, ''))
  .replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

/* 강의자료실(LearningX): 토큰으로 외부 도구를 열어 LearningX 열쇠(2시간짜리)를 받는다 */
async function learningx(token: string, cid: number, tool: string) {
  const sl = await capi(token, `/courses/${cid}/external_tools/sessionless_launch?id=${tool}`) as { url?: string } | null;
  if (!sl || !sl.url || !sl.url.startsWith(LMS + '/')) return null;
  const jar = new Jar();
  const pg = await follow(jar, sl.url);
  const ft = pg.text.match(/<form\b[^>]*>([\s\S]*?)<\/form>/);
  const act = ft && ft[0].match(/action="([^"]+)"/);
  if (!ft || !act) return null;
  const f = new URLSearchParams();
  for (const m of ft[1].matchAll(/<input\b[^>]*>/g)) {
    const n = m[0].match(/name="([^"]+)"/), v = m[0].match(/value="([^"]*)"/);
    if (n) f.set(unesc(n[1]), unesc(v ? v[1] : ''));
  }
  const to = new URL(unesc(act[1]), pg.url).href;
  if (!to.startsWith(LMS + '/')) return null;
  const r = await hit(jar, to, { method: 'POST', headers: form, body: f });
  const loc = r.headers.get('Location');
  await r.body?.cancel();
  if (!jar.get('xn_api_token') && r.status >= 300 && r.status < 400 && loc) {
    const nx = new URL(loc, to).href;
    if (nx.startsWith(LMS + '/')) await follow(jar, nx);
  }
  const xt = jar.get('xn_api_token');
  if (!xt) return null;
  const t = decodeURIComponent(xt);
  let login = '';
  try { login = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).user_login || ''; } catch { /* */ }
  return login ? { t, login } : null;
}

async function sync(token: string, since?: string) {
  type C = { id: number; name: string; course_code?: string; access_restricted_by_date?: boolean };
  const cs = ((await capi(token, '/courses?enrollment_state=active&per_page=100', true)) as C[]).filter(c => c && c.id && c.name && !c.access_restricted_by_date);
  const out = { courses: [] as unknown[], tasks: [] as unknown[], notices: [] as unknown[], files: [] as unknown[] };

  let tool = '';
  await Promise.all(cs.map(async c => {
    out.courses.push({ id: c.id, name: c.name, code: c.course_code || '' });
    type A = { id: number; name: string; due_at: string | null; created_at: string; html_url: string; submission?: { submitted_at?: string; workflow_state?: string } };
    const as = (await capi(token, `/courses/${c.id}/assignments?include[]=submission&per_page=100`, true)) as A[];
    for (const a of as) {
      const s = a.submission;
      out.tasks.push({ id: a.id, course: c.id, name: a.name, due: a.due_at, at: a.created_at, url: a.html_url,
        done: !!(s && (s.submitted_at || ['submitted', 'graded', 'pending_review'].includes(s.workflow_state || ''))) });
    }
    if (!tool) {
      const tabs = (await capi(token, `/courses/${c.id}/tabs`)) as { label: string; html_url: string }[] | null;
      const t = (tabs || []).find(x => /강의자료/.test(x.label || ''));
      const m = t && t.html_url.match(/external_tools\/(\d+)/);
      if (m) tool = m[1];
    }
  }));

  const sd = since && !isNaN(Date.parse(since)) ? new Date(Date.parse(since) - 3 * 864e5) : new Date(Date.now() - 120 * 864e5);
  const ed = new Date(Date.now() + 864e5);
  for (let i = 0; i < cs.length; i += 10) {
    const ctx = cs.slice(i, i + 10).map(c => 'context_codes[]=course_' + c.id).join('&');
    const an = (await capi(token, `/announcements?${ctx}&start_date=${sd.toISOString()}&end_date=${ed.toISOString()}&per_page=100`, true)) as { id: number; title: string; message: string; posted_at: string; html_url: string; context_code: string }[];
    for (const a of an) out.notices.push({ id: a.id, course: Number(String(a.context_code || '').replace('course_', '')), title: a.title, text: plain(a.message).slice(0, 600), at: a.posted_at, url: a.html_url });
  }

  if (tool && cs.length) {
    try {
      const lx = await learningx(token, cs[0].id, tool);
      if (lx) await Promise.all(cs.map(async c => {
        const r = await safeFetch(`${LMS}/learningx/api/v1/courses/${c.id}/resources_db?user_login=${encodeURIComponent(lx.login)}`,
          { headers: { Authorization: 'Bearer ' + lx.t, Accept: 'application/json', 'User-Agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(12000) });
        if (!r.ok) { await r.body?.cancel(); return; }
        const d = await r.json();
        const list = Array.isArray(d) ? d : (d && (d.resources || d.items)) || [];
        for (const x of list) {
          if (x.published === false) continue;
          const cc = x.commons_content || {};
          out.files.push({ id: x.resource_id, course: c.id, title: x.title, file: cc.file_name || '', url: `${LMS}/courses/${c.id}/external_tools/${tool}` });
        }
      }));
    } catch (e) { if (e instanceof Fail && e.code === 'token') throw e; }
  }
  return out;
}

async function revoke(token: string) {
  const r = await safeFetch(LMS + '/login/oauth2/token', { method: 'DELETE', headers: { Authorization: 'Bearer ' + token, 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
  await r.body?.cancel();
  return r.ok || r.status === 401;
}

/* ---------- 요청 처리 ---------- */
async function signedIn(req: Request) {
  const auth = req.headers.get('Authorization') || '';
  if (!/^Bearer\s+\S+/.test(auth)) return false;
  const base = Deno.env.get('SUPABASE_URL'), key = Deno.env.get('SUPABASE_ANON_KEY') || req.headers.get('apikey') || '';
  try {
    const r = await fetch(base + '/auth/v1/user', { headers: { Authorization: auth, apikey: key }, signal: AbortSignal.timeout(5000) });
    await r.body?.cancel();
    return r.ok;
  } catch { return false; }
}

const TOKEN_RE = /^[A-Za-z0-9~]{20,200}$/;

Deno.serve(async (req) => {
  const o = req.headers.get('Origin') || '';
  const H = {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
    'Cache-Control': 'no-store',
  };
  const send = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { ...H, 'Content-Type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response('ok', { headers: H });
  if (req.method !== 'POST') return send(405, { error: 'method' });
  if (!await signedIn(req)) return send(401, { error: 'login' });

  let b: { action?: string; id?: string; pw?: string; token?: string; since?: string };
  try { b = await req.json(); } catch { return send(400, { error: 'input' }); }
  try {
    if (b.action === 'login') {
      const id = String(b.id || '').trim(), pw = String(b.pw || '');
      b.pw = undefined;
      if (!id || !pw || id.length > 40 || pw.length > 100) return send(400, { error: 'input' });
      return send(200, await login(id, pw));
    }
    if (b.action === 'sync') {
      if (!TOKEN_RE.test(b.token || '')) return send(400, { error: 'input' });
      return send(200, await sync(b.token!, b.since));
    }
    if (b.action === 'revoke') {
      if (!TOKEN_RE.test(b.token || '')) return send(400, { error: 'input' });
      return send(200, { ok: await revoke(b.token!) });
    }
    return send(400, { error: 'input' });
  } catch (e) {
    if (e instanceof Fail) return send(e.code === 'token' ? 401 : 422, { error: e.code, msg: e.msg });
    /* 요청 내용(아이디·비밀번호·토큰)은 남기지 않고 오류 종류만 남긴다 */
    console.warn('hyon', b.action, e instanceof Error ? e.name : 'error');
    return send(502, { error: 'net' });
  }
});
