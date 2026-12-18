import { Check, LockKeyhole, Receipt, Smartphone, UserRound } from "lucide-react";
import type { ReactNode } from "react";

export function SubscriptionHeader({
  title,
  account,
  checkout,
}: {
  title: string;
  account?: string;
  checkout?: boolean;
}) {
  return (
    <header className="subscription-header">
      <p>مدیریت فروش، انبار و حساب‌ها</p>
      <h1>
        کامیکس<span>{title}</span>
      </h1>
      {account && (
        <p>
          حساب شما <bdi>{account}</bdi>
        </p>
      )}
      {checkout && (
        <p>پس از تأیید پرداخت، نسخهٔ وب و لینک دانلود مستقیم اپ اندروید در دسترس شماست.</p>
      )}
    </header>
  );
}

export function AccountBrand() {
  return (
    <div className="subscription-brand">
      <Receipt size={22} /> حسابداری کامیکس
    </div>
  );
}

export function AccountField({
  kind,
  filled,
  children,
}: {
  kind: "phone" | "user" | "password";
  filled: boolean;
  children: ReactNode;
}) {
  const Icon = kind === "password" ? LockKeyhole : kind === "phone" ? Smartphone : UserRound;
  return (
    <div className="account-field">
      <Icon aria-hidden size={17} />
      {children}
      {filled && <Check className="account-check" aria-hidden size={18} strokeWidth={3} />}
    </div>
  );
}

export function AccountProgress({ first, second }: { first: boolean; second: boolean }) {
  const count = Number(first) + Number(second);
  return (
    <div className="account-progress" role="status">
      <i data-filled={first} />
      <i data-filled={second} />
      <b>{count.toLocaleString("fa-IR")} از ۲</b>
      {count === 2 ? "هر دو فیلد پر شده‌اند" : "اطلاعات حساب را وارد کنید"}
    </div>
  );
}
