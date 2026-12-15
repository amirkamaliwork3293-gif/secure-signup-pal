import brandIcon from "../../branding/android-icons/mipmap-mdpi-v4/ic_launcher_round.png";

export function SubscriptionHeader({ title, account }: { title: string; account?: string }) {
  return (
    <header className="subscription-header">
      <div className="subscription-brand">
        <img src={brandIcon} alt="" width="34" height="34" />
        حسابداری کامیکس
      </div>
      <h1>{title}</h1>
      {account && <p className="subscription-account">حساب شما <bdi>{account}</bdi></p>}
      <p className="subscription-access">پس از تأیید پرداخت، نسخهٔ وب و لینک دانلود مستقیم اپ اندروید در دسترس شماست.</p>
      <div className="subscription-book" aria-hidden="true">
        <span className="subscription-monogram">K</span>
      </div>
    </header>
  );
}
