/**
 * مسیر جایگزین سوپابیس (fallback-fetch + proxy.server) بدون شبکهٔ واقعی.
 * اجرا: npx --yes tsx --tsconfig tsconfig.json scripts/test-supabase-fallback.ts
 */
import assert from "node:assert/strict";
import {
  createFallbackFetch,
  PROXY_STICKY_MS,
  PROXY_UNTIL_KEY,
  REFRESH_DIRECT_TIMEOUT_MS,
} from "../src/integrations/supabase/fallback-fetch.ts";
import {
  isSupabaseProxyPath,
  proxySupabaseRequest,
} from "../src/integrations/supabase/proxy.server.ts";

const SB = "https://abc.supabase.co";
const PROXY = "https://kamixapp.ir/sb";

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

type Call = { url: string; init?: RequestInit };

function fakeFetch(behave: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return behave(url, init);
  }) as typeof fetch;
  return { fn, calls };
}

const failDirect = (url: string) =>
  url.startsWith(SB)
    ? Promise.reject(new TypeError("Failed to fetch"))
    : Promise.resolve(new Response("via-proxy"));

// ۱) مسیر مستقیم سالم → اصلاً سراغ پروکسی نمی‌رود
{
  const { fn, calls } = fakeFetch(async () => new Response("direct"));
  const storage = memoryStorage();
  const f = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => PROXY,
    baseFetch: fn,
    storage,
  });
  const res = await f(`${SB}/rest/v1/user_data?select=*`, { method: "GET" });
  assert.equal(await res.text(), "direct");
  assert.equal(calls.length, 1);
  assert.equal(storage.m.size, 0);
}

// ۲) مستقیم «Failed to fetch» → همان درخواست (با بدنه و هدرها) از پروکسی، و حالت پروکسی ذخیره می‌شود
{
  const { fn, calls } = fakeFetch(failDirect);
  const storage = memoryStorage();
  let t = 1_000;
  const f = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => PROXY,
    baseFetch: fn,
    storage,
    now: () => t,
  });
  const body = JSON.stringify({ email: "a@kamali.local", password: "x" });
  const res = await f(`${SB}/auth/v1/token?grant_type=password`, {
    method: "POST",
    body,
    headers: { apikey: "k" },
  });
  assert.equal(await res.text(), "via-proxy");
  assert.equal(calls[1].url, `${PROXY}/auth/v1/token?grant_type=password`);
  assert.equal(calls[1].init?.body, body);
  assert.equal(calls[1].init?.method, "POST");
  assert.equal(storage.getItem(PROXY_UNTIL_KEY), String(1_000 + PROXY_STICKY_MS));

  // درخواست بعدی مستقیم امتحان نمی‌شود
  calls.length = 0;
  await f(`${SB}/rest/v1/user_data`);
  assert.deepEqual(
    calls.map((c) => c.url),
    [`${PROXY}/rest/v1/user_data`],
  );

  // بعد از مهلت دوباره مستقیم
  t += PROXY_STICKY_MS + 1;
  calls.length = 0;
  await f(`${SB}/rest/v1/user_data`);
  assert.equal(calls[0].url, `${SB}/rest/v1/user_data`);
}

// ۳) مستقیم معلق → بعد از مهلت از پروکسی
{
  const { fn, calls } = fakeFetch((url, init) =>
    url.startsWith(SB)
      ? new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        )
      : Promise.resolve(new Response("via-proxy")),
  );
  const f = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => PROXY,
    baseFetch: fn,
    storage: memoryStorage(),
    directTimeoutMs: 20,
  });
  const res = await f(`${SB}/rest/v1/x`);
  assert.equal(await res.text(), "via-proxy");
  assert.equal(calls.length, 2);
}

// ۳ب) تازه‌سازی توکن: ارسال دوباره از مسیر جایگزین باید داخل پنجرهٔ ۱۰ ثانیه‌ای سوپابیس
//      برای «استفادهٔ دوباره از همان توکن» باشد، وگرنه نشست باطل می‌شود
{
  assert.ok(REFRESH_DIRECT_TIMEOUT_MS < 10_000, "refresh replay must stay inside the reuse window");
  const { fn, calls } = fakeFetch((url, init) =>
    url.startsWith(SB)
      ? new Promise((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        )
      : Promise.resolve(new Response("via-proxy", { headers: { "content-type": "application/json" } })),
  );
  const f = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => PROXY,
    baseFetch: fn,
    storage: memoryStorage(),
    directTimeoutMs: 60_000,
    refreshDirectTimeoutMs: 30,
  });
  const started = Date.now();
  const res = await f(`${SB}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    body: JSON.stringify({ refresh_token: "r1" }),
  });
  assert.equal(await res.text(), "via-proxy");
  assert.equal(calls.length, 2);
  assert.ok(Date.now() - started < 2000, "refresh request waited for the long timeout");
}

// ۴) هر دو مسیر قطع (واقعاً آفلاین) → همان خطای اصلی، حالت پروکسی ذخیره نمی‌شود
{
  const { fn } = fakeFetch(async () => {
    throw new TypeError("Failed to fetch");
  });
  const storage = memoryStorage();
  const f = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => PROXY,
    baseFetch: fn,
    storage,
  });
  await assert.rejects(f(`${SB}/rest/v1/x`), /Failed to fetch/);
  assert.equal(storage.m.size, 0);
}

// ۵) لغو توسط خود برنامه → تلاش دوباره از پروکسی نیست
{
  const { fn, calls } = fakeFetch(
    (_url, init) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      ),
  );
  const f = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => PROXY,
    baseFetch: fn,
    storage: memoryStorage(),
  });
  const ctrl = new AbortController();
  const p = f(`${SB}/rest/v1/x`, { signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(p);
  assert.equal(calls.length, 1);
}

// ۶) بدون مسیر جایگزین (سرور) یا آدرس دیگر → دست‌نخورده
{
  const { fn, calls } = fakeFetch(failDirect);
  const f = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => null,
    baseFetch: fn,
    storage: memoryStorage(),
  });
  await assert.rejects(f(`${SB}/rest/v1/x`), /Failed to fetch/);
  assert.equal(calls.length, 1);
  const g = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => PROXY,
    baseFetch: fn,
    storage: memoryStorage(),
  });
  await g("https://kamixapp.ir/favicon.ico");
  assert.equal(calls.length, 2);
}

// ۷) حالت پروکسی ولی سایت در دسترس نیست → مستقیم، و برگشت به حالت عادی
{
  const { fn } = fakeFetch((url) =>
    url.startsWith(PROXY)
      ? Promise.reject(new TypeError("Failed to fetch"))
      : Promise.resolve(new Response("direct")),
  );
  const storage = memoryStorage();
  storage.setItem(PROXY_UNTIL_KEY, String(Date.now() + 60_000));
  const f = createFallbackFetch({
    supabaseUrl: SB,
    proxyBase: () => PROXY,
    baseFetch: fn,
    storage,
  });
  assert.equal(await (await f(`${SB}/rest/v1/x`)).text(), "direct");
  assert.equal(storage.m.size, 0);
}

// ─── proxy.server ─────────────────────────────────────────────────────────────
assert.equal(isSupabaseProxyPath("/sb/auth/v1/token"), true);
assert.equal(isSupabaseProxyPath("/sbx"), false);
assert.equal(isSupabaseProxyPath("/login"), false);

{
  const { fn, calls } = fakeFetch(
    async () =>
      new Response('{"ok":true}', {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "set-cookie": "a=b",
        },
      }),
  );
  const req = new Request("https://kamixapp.ir/sb/rest/v1/user_data?select=id", {
    method: "PATCH",
    body: '{"a":1}',
    headers: {
      apikey: "k",
      authorization: "Bearer t",
      prefer: "return=representation",
      cookie: "secret=1",
      "x-forwarded-for": "1.2.3.4",
      "content-type": "application/json",
    },
  });
  const res = await proxySupabaseRequest(req, SB, fn);
  assert.equal(calls[0].url, `${SB}/rest/v1/user_data?select=id`);
  const h = new Headers(calls[0].init?.headers);
  assert.equal(h.get("apikey"), "k");
  assert.equal(h.get("authorization"), "Bearer t");
  assert.equal(h.get("prefer"), "return=representation");
  assert.equal(h.get("cookie"), null);
  assert.equal(h.get("x-forwarded-for"), null);
  assert.equal(new TextDecoder().decode(calls[0].init?.body as ArrayBuffer), '{"a":1}');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-encoding"), null);
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(await res.text(), '{"ok":true}');
}

// فقط APIهای سوپابیس؛ مسیر دیگر یا پیمایش پوشه رد می‌شود
for (const path of ["/sb/", "/sb/pg/query", "/sb/../admin", "/sb/realtime/v1/websocket"]) {
  const { fn, calls } = fakeFetch(async () => new Response("x"));
  const res = await proxySupabaseRequest(new Request(`https://kamixapp.ir${path}`), SB, fn);
  assert.equal(res.status, 404, path);
  assert.equal(calls.length, 0, path);
}

// سوپابیس در دسترس سرور نیست → 502 (کلاینت آن را پاسخ می‌بیند، نه قطعی)
{
  const { fn } = fakeFetch(async () => {
    throw new Error("down");
  });
  const origError = console.error;
  console.error = () => {};
  const res = await proxySupabaseRequest(
    new Request("https://kamixapp.ir/sb/auth/v1/health"),
    SB,
    fn,
  );
  console.error = origError;
  assert.equal(res.status, 502);
}

console.log("test-supabase-fallback: ok");

// A stalled token response (including a stall after headers) must release the login.
{
  const { fn, calls } = fakeFetch(async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      init?.signal?.addEventListener("abort", () => controller.error(new Error("timeout")));
    },
  })));
  const f = createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn, directTimeoutMs: 20 });
  await assert.rejects(f(SB + "/auth/v1/token?grant_type=password"), /timeout/);
  assert.equal(calls.length, 2);
}

for (const status of [400, 429, 504]) {
  const { fn, calls } = fakeFetch(async url =>
    url.startsWith(SB) ? new Response("direct", { status }) : new Response("proxy")
  );
  const f = createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn });
  const response = await f(SB + "/auth/v1/token?grant_type=password", { method: "POST" });
  assert.equal(response.status, status === 504 ? 200 : status);
  assert.equal(calls.length, status === 504 ? 2 : 1);
}

// ── Token refresh: answers that must not sign the device out ──
// supabase-js deletes the saved session on any non-5xx refresh error. A 429 (every proxied
// user shares our server's IP for Supabase's per-IP limit) or a non-JSON page (filtering,
// captive portal) must count as "no answer", not as "token rejected".
const REFRESH = SB + "/auth/v1/token?grant_type=refresh_token";
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = (status: number) =>
  new Response("<html>blocked</html>", { status, headers: { "content-type": "text/html" } });

// direct 429 → proxy answers → used, and no 30-minute sticky proxy (Supabase is reachable)
{
  const { fn, calls } = fakeFetch(async (url) =>
    url.startsWith(SB) ? json(429, { code: "over_request_rate_limit" }) : json(200, { access_token: "new" }),
  );
  const storage = memoryStorage();
  const f = createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn, storage });
  const res = await f(REFRESH, { method: "POST", body: "{}" });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(storage.m.get(PROXY_UNTIL_KEY), undefined);
}

// direct block page (200 HTML) → proxy answers → used, and proxy becomes sticky
{
  const { fn } = fakeFetch(async (url) => (url.startsWith(SB) ? html(200) : json(200, { access_token: "new" })));
  const storage = memoryStorage();
  const f = createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn, storage });
  assert.equal((await f(REFRESH, { method: "POST", body: "{}" })).status, 200);
  assert.ok(storage.m.get(PROXY_UNTIL_KEY));
}

// both routes give no usable answer → throws (network-style), never hands supabase-js a 429/HTML
for (const bad of [() => json(429, { code: "over_request_rate_limit" }), () => html(403)]) {
  const { fn } = fakeFetch(async () => bad());
  const f = createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn });
  await assert.rejects(f(REFRESH, { method: "POST", body: "{}" }), /no-usable-answer/);
}

// sticky proxy returns 429 → direct tried and used
{
  const { fn, calls } = fakeFetch(async (url) =>
    url.startsWith(PROXY) ? json(429, {}) : json(200, { access_token: "new" }),
  );
  const storage = memoryStorage();
  storage.setItem(PROXY_UNTIL_KEY, String(Date.now() + PROXY_STICKY_MS));
  const f = createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn, storage });
  assert.equal((await f(REFRESH, { method: "POST", body: "{}" })).status, 200);
  assert.equal(calls.length, 2);
}

// a genuine rejection (JSON 400) still reaches supabase-js untouched, on the first route
{
  const { fn, calls } = fakeFetch(async () => json(400, { code: "refresh_token_not_found" }));
  const f = createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn });
  assert.equal((await f(REFRESH, { method: "POST", body: "{}" })).status, 400);
  assert.equal(calls.length, 1);
}

// non-refresh requests are untouched (a 429 on REST is the caller's business)
{
  const { fn, calls } = fakeFetch(async () => json(429, {}));
  const f = createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn });
  assert.equal((await f(`${SB}/rest/v1/user_data`)).status, 429);
  assert.equal(calls.length, 1);
}

// End to end with real supabase-js: an expired session survives 429/HTML, dies on a real rejection.
{
  const { createClient } = await import("@supabase/supabase-js");
  const STORAGE_KEY = "sb-abc-auth-token";
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) - 60; // access token already expired
  const accessToken = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "u1", exp, role: "authenticated" })}.sig`;
  const stored = JSON.stringify({
    access_token: accessToken,
    refresh_token: "rt-1",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: exp,
    user: { id: "u1", aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "" },
  });

  async function sessionSurvives(answer: () => Response): Promise<boolean> {
    const mem = memoryStorage();
    mem.setItem(STORAGE_KEY, stored);
    const { fn } = fakeFetch(async () => answer());
    const client = createClient(SB, "anon-key", {
      global: { fetch: createFallbackFetch({ supabaseUrl: SB, proxyBase: () => PROXY, baseFetch: fn }) },
      auth: { storage: mem, storageKey: STORAGE_KEY, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false },
    });
    await client.auth.getSession();
    return mem.getItem(STORAGE_KEY) !== null;
  }

  assert.equal(await sessionSurvives(() => json(429, { code: "over_request_rate_limit" })), true, "429 kept session");
  assert.equal(await sessionSurvives(() => html(403)), true, "block page kept session");
  assert.equal(await sessionSurvives(() => html(200)), true, "200 HTML kept session");
  assert.equal(
    await sessionSurvives(() => json(400, { code: "refresh_token_not_found", msg: "Invalid Refresh Token" })),
    false,
    "real rejection still signs out",
  );
}

console.log("test-supabase-fallback refresh guard: ok");
