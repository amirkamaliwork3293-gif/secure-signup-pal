import { useEffect, useState } from "react";

export const supportSchedule = "پاسخ‌گویی تلفنی هر روز از ۸ صبح تا ۲ بعدازظهر به وقت تهران";
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tehran", hour: "2-digit", hourCycle: "h23" });

export function supportOpenAt(now: Date) {
  const hour = Number(clock.format(now));
  return hour >= 8 && hour < 14;
}

export function useSupportHours() {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const refresh = () => {
      clearTimeout(timer);
      const now = new Date();
      setAvailable(supportOpenAt(now));
      timer = setTimeout(refresh, 60000 - now.getTime() % 60000);
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return available;
}
