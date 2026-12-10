/**
 * ثبت‌نام نباید رمز حساب موجود را عوض کند و خطای داخلی را لو ندهد.
 * اجرا: node scripts/test-signup-errors.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SIGNUP_RETRY_LATER,
  SIGNUP_USERNAME_TAKEN,
  isAuthUserAlreadyRegistered,
  missingSignupColumnFromError,
  publicSignupCreateUserError,
  publicSignupProfileError,
  shouldRetrySignupWithoutOptionalColumns,
  shouldReuseExistingAuthUser,
  stripSignupColumn,
} from "../src/lib/signup-errors.ts";
import { settleQuery } from "../src/lib/settle-query.ts";

assert.equal(isAuthUserAlreadyRegistered("User already registered"), true);
assert.equal(publicSignupCreateUserError("User already registered"), SIGNUP_USERNAME_TAKEN);
assert.equal(publicSignupCreateUserError("duplicate key value"), SIGNUP_USERNAME_TAKEN);
assert.equal(publicSignupCreateUserError("JWT expired in schema xyz"), SIGNUP_RETRY_LATER);
assert.ok(!publicSignupCreateUserError("column profiles.secret does not exist").includes("column"));
assert.equal(publicSignupProfileError("duplicate key"), SIGNUP_USERNAME_TAKEN);
assert.equal(shouldRetrySignupWithoutOptionalColumns("Could not find the 'phone' column"), true);
assert.equal(shouldRetrySignupWithoutOptionalColumns("over quota"), false);
assert.equal(missingSignupColumnFromError("Could not find the 'client_ip' column of 'signup_requests'"), "client_ip");
assert.equal(missingSignupColumnFromError("permission denied"), null);
assert.equal("phone" in stripSignupColumn({ phone: "09", username: "ali" }, "phone"), false);
assert.equal(shouldReuseExistingAuthUser("User already registered", false), true);
assert.equal(shouldReuseExistingAuthUser("User already registered", true), false);
assert.equal(shouldReuseExistingAuthUser("network down", false), false);

const thenableNoCatch = {
  then(onFulfilled, onRejected) {
    return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
  },
};
assert.equal(typeof thenableNoCatch.catch, "undefined");
assert.throws(
  () => thenableNoCatch.catch(() => {}),
  TypeError,
);
await settleQuery(thenableNoCatch);

const rejectingThenable = {
  then(_onFulfilled, onRejected) {
    return Promise.reject(new Error("builder failed")).then(_onFulfilled, onRejected);
  },
};
await settleQuery(rejectingThenable);

const authSrc = readFileSync(new URL("../src/lib/auth.functions.ts", import.meta.url), "utf8");

const signupHandler = authSrc.slice(
  authSrc.indexOf("export const submitSignupRequest"),
  authSrc.indexOf("export const checkRequestStatus"),
);
assert.doesNotMatch(
  signupHandler,
  /\.insert\([\s\S]{0,120}\)\.catch/,
  "insert().catch روی کوئری PostgREST ثبت‌نام را می‌شکند",
);
assert.doesNotMatch(
  signupHandler,
  /\.delete\(\)[\s\S]{0,80}\.catch/,
  "delete().catch روی کوئری PostgREST cleanup ثبت‌نام را می‌شکند",
);
assert.match(signupHandler, /settleQuery/);
assert.equal(
  signupHandler.includes("updateUserById"),
  false,
  "ثبت‌نام نباید رمز کاربر موجود را با updateUserById عوض کند",
);
assert.equal(
  signupHandler.includes("deleteUser"),
  false,
  "ثبت‌نام ناقص نباید حساب را پاک کند — رمز و درخواست می‌سوزد",
);
assert.match(signupHandler, /shouldReuseExistingAuthUser/);
assert.match(signupHandler, /findAuthUserByUsername/);

const pwUpdates = [...authSrc.matchAll(/updateUserById/g)];
assert.equal(
  pwUpdates.length,
  4,
  `فقط ورود ادمین (رمز تصادفی نشست)، ریست دستی ادمین ، بازیابی با کد یک‌بارمصرف و helper تک‌منظوره‌ی app_metadata مجازند، got ${pwUpdates.length}`,
);
// helper app_metadata هرگز نباید رمز یا فیلد دیگری را بنویسد
const metaHelper = authSrc.slice(
  authSrc.indexOf("async function updateAuthAppMetadata"),
  authSrc.indexOf('const RECEIPT_NOTES_KEY'),
);
assert.ok(metaHelper.includes("updateUserById"), "helper app_metadata پیدا نشد");
assert.doesNotMatch(metaHelper, /password|email|user_metadata/, "helper app_metadata فقط باید app_metadata بنویسد");
assert.match(metaHelper, /\{\s*app_metadata: appMetadata,\s*\}/);
assert.match(authSrc, /adminResetUserPassword/);
assert.match(authSrc, /sessionPass/);

console.log("signup-errors + password mutation audit ok");

const checkoutSignup = authSrc.split("export const openCheckoutAccount")[1].split("export const recoverCheckoutAccount")[0];
assert.doesNotMatch(checkoutSignup, /updateUserById|deleteUser/);
const recovery = authSrc.split("export const recoverCheckoutAccount")[1];
assert.ok(recovery.indexOf('.delete()') < recovery.indexOf('updateUserById'));
assert.match(recovery, /updateUserById\(row.user_id/);
