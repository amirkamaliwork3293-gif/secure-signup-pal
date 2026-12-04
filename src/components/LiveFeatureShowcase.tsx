import { useEffect, useRef, useState, type CSSProperties } from "react";
import "./LiveFeatureShowcase.css";

const features = [
  ["scan", "اسکن بارکد با دوربین", "دوربین گوشی را روی بارکد کالا بگیر."],
  ["assistant", "دستیار هوشمند", "سؤالت را از دستیار کامیکس بپرس."],
  ["customers", "پنل مشتریان", "اطلاعات هر مشتری را یک‌جا ببین."],
  ["voice", "ثبت صوتی فاکتور", "اقلام فاکتور را با صدایت وارد کن."],
] as const;
const desktopQuery = "(min-width: 900px) and (min-height: 620px)";
const last = features.length - 1;

export function LiveFeatureShowcase() {
  const section = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);

  const [imagesReady, setImagesReady] = useState(false);

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setImagesReady(true);
        observer.disconnect();
      }
    }, { rootMargin: "240px 0px" });
    observer.observe(section.current!);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const outer = section.current!;
    const sticky = stage.current!;
    const track = rail.current!;
    const desktop = matchMedia(desktopQuery);
    let current = -1;
    function sync() {
      const travel = outer.offsetHeight - sticky.offsetHeight;
      const progress = desktop.matches
        ? (parseFloat(getComputedStyle(sticky).top) - outer.getBoundingClientRect().top) / Math.max(1, travel)
        : Math.abs(track.scrollLeft) / Math.max(1, track.scrollWidth - track.clientWidth);
      const next = Math.max(0, Math.min(last, Math.round(progress * last)));
      if (next !== current) {
        current = next;
        setActive(next);
      }
    }
    sync();
    window.addEventListener("scroll", sync, { passive: true });
    track.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    return () => {
      window.removeEventListener("scroll", sync);
      track.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  function go(index: number) {
    if (index < 0 || index > last) return;
    if (matchMedia(desktopQuery).matches) {
      const outer = section.current!;
      const sticky = stage.current!;
      window.scrollBy({ top: outer.getBoundingClientRect().top - parseFloat(getComputedStyle(sticky).top)
        + (outer.offsetHeight - sticky.offsetHeight) * index / last, behavior: "instant" });
    } else {
      const track = rail.current!;
      track.scrollTo({ left: -(track.scrollWidth - track.clientWidth) * index / last,
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    }
  }

  return (
    <section id="live-showcase" className="kx-counter" ref={section} aria-labelledby="counter-title" dir="rtl">
      <div className="kx-stage" ref={stage}>
        <h2 id="counter-title">روی پیشخوان کامیکس</h2>
        <div className="kx-display" onKeyDown={e => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            go(active + (e.key === "ArrowLeft" ? 1 : -1));
          }
        }}>
          <div className="kx-shelf" />
          <div className="kx-rail" ref={rail} tabIndex={0} role="group" aria-label="مرور قابلیت‌ها با کلیدهای جهت‌نما">
            {features.map(([id], index) => (
              <div key={id} className="kx-slide" data-active={index === active} style={{ "--offset": index - active } as CSSProperties}>
                <img alt="" width="580" height="420" loading="lazy" decoding="async" fetchPriority="low"
                  src={imagesReady ? `/counter/${id}-420.webp` : undefined}
                  srcSet={imagesReady ? `/counter/${id}-420.webp 420w, /counter/${id}-720.webp 720w` : undefined}
                  sizes="(max-width: 899px) min(79vw, 468px), 540px" />
              </div>
            ))}
          </div>
          <div className="kx-caption" aria-live="polite" aria-atomic="true">
            <h3>{features[active][1]}</h3><p className="lp-body">{features[active][2]}</p>
          </div>
          <div className="kx-controls">
            <button type="button" aria-label="قابلیت قبلی" aria-disabled={active === 0} onClick={() => go(active - 1)}>→</button>
            <span>{(active + 1).toLocaleString("fa-IR")} از ۴</span>
            <button type="button" aria-label="قابلیت بعدی" aria-disabled={active === last} onClick={() => go(active + 1)}>←</button>
          </div>
        </div>
      </div>
    </section>
  );
}
