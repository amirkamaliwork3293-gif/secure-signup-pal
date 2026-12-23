/**
 * نشست معتبر نباید به‌خاطر خطای پروفایل به unauthenticated تبدیل شود.
 * نقش ادمین از کش نمی‌آید. اجرا: node scripts/test-auth-session.mjs
 */
import assert from "node:assert/strict";
import {
  STAY_SIGNED_IN_KEY,
  hasStoredAuthSession,
  classifyUserAccess,
  clearStaySignedIn,
  pickProfileForSession,
  readStaySignedIn,
  shouldKeepExistingSession,
  shouldRestoreDeviceSession,
  shouldSyncOnAuthEvent,
  synthesizeProfileFromSession,
  writeStaySignedIn,
} from "../src/lib/auth-session.ts";

{
  const url = "https://api.kamixapp.ir";
  const values = new Map([["sb-previous-auth-token", "old"]]);
  const storage = { getItem: (key) => values.get(key) ?? null };
  assert.equal(hasStoredAuthSession(url, storage), false);
  values.set("sb-api-auth-token", "current");
  assert.equal(hasStoredAuthSession(url, storage), true);
  assert.equal(values.get("sb-previous-auth-token"), "old");
  assert.equal(hasStoredAuthSession(url, { getItem() { throw new Error("blocked"); } }), false);
}

const session = {
  id: "u1",
  email: "ali@kamali.local",
  user_metadata: { username: "ali", first_name: "علی", last_name: "کمالی" },
};

const active = {
  id: "u1",
  username: "ali",
  first_name: "علی",
  last_name: "کمالی",
  plan: "1month",
  status: "active",
  start_date: "2026-01-01",
  end_date: "2027-01-01",
  created_at: "2026-01-01",
};

{
  const live = pickProfileForSession({
    session,
    live: active,
    liveIsAdmin: true,
    cached: { profile: active, isAdmin: true },
  });
  assert.equal(live.source, "live");
  assert.equal(live.isAdmin, true);
}

{
  const cached = pickProfileForSession({
    session,
    live: null,
    liveIsAdmin: true,
    cached: { profile: active, isAdmin: true },
  });
  assert.equal(cached.source, "cache");
  assert.equal(cached.isAdmin, false, "نقش ادمین از کش نیاید");
  assert.equal(classifyUserAccess(cached.profile, cached.isAdmin), "authenticated");
}

{
  const fallback = pickProfileForSession({
    session,
    live: null,
    liveIsAdmin: false,
    cached: null,
  });
  assert.equal(fallback.source, "session");
  assert.equal(fallback.isAdmin, false);
  assert.equal(fallback.profile.username, "ali");
  assert.equal(classifyUserAccess(fallback.profile, false), "pending");
}

{
  const syn = synthesizeProfileFromSession(session);
  assert.equal(syn.id, "u1");
  assert.equal(syn.status, "pending");
}

assert.equal(shouldSyncOnAuthEvent("SIGNED_OUT", "authenticated"), true);
assert.equal(shouldSyncOnAuthEvent("SIGNED_IN", "authenticated"), false);
assert.equal(shouldSyncOnAuthEvent("SIGNED_IN", "authenticated", "a", "b"), true);
assert.equal(shouldSyncOnAuthEvent("SIGNED_IN", "expired"), false);
assert.equal(shouldSyncOnAuthEvent("SIGNED_IN", "unauthenticated"), true);
assert.equal(shouldSyncOnAuthEvent("SIGNED_IN", "offline-cached"), true);
assert.equal(shouldSyncOnAuthEvent("INITIAL_SESSION", "unauthenticated"), true);
assert.equal(shouldSyncOnAuthEvent("INITIAL_SESSION", "authenticated"), false);
assert.equal(shouldSyncOnAuthEvent("USER_UPDATED", "authenticated"), false);
assert.equal(shouldSyncOnAuthEvent("TOKEN_REFRESHED", "authenticated"), false);
// برنامه با دادهٔ روی دستگاه باز است (تازه‌سازی نشست هنگام شروع جواب نداد): وقتی نشست
// بعداً تازه شد باید همگام‌سازی دوباره راه بیفتد.
assert.equal(shouldSyncOnAuthEvent("TOKEN_REFRESHED", "offline-cached", "a", "a"), true);
assert.equal(shouldSyncOnAuthEvent("TOKEN_REFRESHED", "offline-cached", "a", null), false);
assert.equal(shouldSyncOnAuthEvent("TOKEN_REFRESHED", "unauthenticated", null, "a"), false);

assert.equal(shouldKeepExistingSession("unauthenticated", "authenticated", true), true);
assert.equal(shouldKeepExistingSession("unauthenticated", "loading", true), false);
assert.equal(shouldKeepExistingSession("unauthenticated", "authenticated", false), false);
assert.equal(shouldKeepExistingSession("unauthenticated", "authenticated", false, true), true);
assert.equal(shouldKeepExistingSession("expired", "authenticated", true), false);

assert.equal(
  shouldRestoreDeviceSession({ hasLiveSession: false, explicitSignOut: false, stayUserId: "u1" }),
  true,
);
assert.equal(
  shouldRestoreDeviceSession({ hasLiveSession: false, explicitSignOut: true, stayUserId: "u1" }),
  false,
);
assert.equal(
  shouldRestoreDeviceSession({ hasLiveSession: true, explicitSignOut: false, stayUserId: "u1" }),
  false,
);

const mem = new Map();
const storage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => void mem.set(k, v),
  removeItem: (k) => void mem.delete(k),
};
writeStaySignedIn("u1", storage);
assert.equal(readStaySignedIn(storage), "u1");
assert.equal(mem.get(STAY_SIGNED_IN_KEY), "u1");
clearStaySignedIn(storage);
assert.equal(readStaySignedIn(storage), null);

const expiredProfile = { ...active, status: "expired", end_date: "2020-01-01" };
assert.equal(classifyUserAccess(expiredProfile, false, Date.parse("2026-09-02")), "expired");
assert.equal(classifyUserAccess(expiredProfile, true, Date.parse("2026-09-02")), "authenticated");

const staleActive = { ...active, status: "active", end_date: "2026-01-01" };
assert.equal(
  classifyUserAccess(staleActive, false, Date.parse("2026-09-02")),
  "expired",
  "تاریخ پایان گذشته باید منقضی شود حتی اگر status هنوز active باشد",
);

console.log("auth-session ok");
