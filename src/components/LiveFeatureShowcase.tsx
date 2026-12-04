import { useEffect, useRef, useState } from "react";
import "./LiveFeatureShowcase.css";

const features = [
  ["scan", "اسکن بارکد با دوربین", "دوربین گوشی را روی بارکد کالا بگیر."],
  ["assistant", "دستیار هوشمند", "سؤالت را از دستیار کامیکس بپرس."],
  ["customers", "پنل مشتریان", "اطلاعات هر مشتری را یک‌جا ببین."],
  ["voice", "ثبت صوتی فاکتور", "اقلام فاکتور را با صدایت وارد کن."],
] as const;
const count = features.length;
const wrap = (index: number) => (index % count + count) % count;

export function LiveFeatureShowcase() {
  const section = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [imagesReady, setImagesReady] = useState(false);
  const [visible, setVisible] = useState(false);
  const [paused, setPaused] = useState(false);
  const [focused, setFocused] = useState(false);
  const [reduced, setReduced] = useState(true);
  const touch = useRef<[number, number] | null>(null);

  useEffect(() => {
    const outer = section.current!;
    const sticky = stage.current!;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const syncMotion = () => setReduced(motion.matches);
    syncMotion();
    motion.addEventListener("change", syncMotion);
    const preload = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setImagesReady(true);
        preload.disconnect();
      }
    }, { rootMargin: "240px" });
    preload.observe(outer);
    let inView = false;
    const syncVisibility = () => setVisible(inView && !document.hidden);
    const visibility = new IntersectionObserver(([entry]) => {
      inView = entry.intersectionRatio >= .55;
      syncVisibility();
    }, { threshold: [0, .55] });
    visibility.observe(sticky);
    document.addEventListener("visibilitychange", syncVisibility);

    // Advance relative to the visible object, including after an automatic turn.
    let previousStep: number | undefined;
    function scroll() {
      const travel = outer.offsetHeight - sticky.offsetHeight;
      const progress = (parseFloat(getComputedStyle(sticky).top) - outer.getBoundingClientRect().top) / Math.max(1, travel);
      const step = Math.round(Math.max(0, Math.min(1, progress)) * (count - 1));
      if (previousStep !== undefined && step !== previousStep) {
        const delta = step - previousStep;
        setActive(current => wrap(current + delta));
      }
      previousStep = step;
    }
    scroll();
    window.addEventListener("scroll", scroll, { passive: true });
    return () => {
      visibility.disconnect();
      preload.disconnect();
      document.removeEventListener("visibilitychange", syncVisibility);
      motion.removeEventListener("change", syncMotion);
      window.removeEventListener("scroll", scroll);
    };
  }, []);

  useEffect(() => {
    if (!visible || paused || reduced || focused) return;
    const timer = window.setTimeout(() => setActive(current => wrap(current + 1)), 6500);
    return () => clearTimeout(timer);
  }, [active, visible, paused, reduced, focused]);

  return (
    <section id="counter-showcase" className="kx-counter" ref={section} aria-labelledby="counter-title" dir="rtl">
      <div className="kx-stage" ref={stage} onFocus={() => setFocused(true)}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}>
        <h2 id="counter-title">قابلیت‌هایی که <em>کامیکس</em> را متمایز می‌کند</h2>
        <div className="kx-scene" role="button" tabIndex={0} aria-label="نمایش قابلیت بعدی کامیکس"
          onMouseDown={e => e.preventDefault()}
          onClick={e => {
            if (!("pointerType" in e.nativeEvent) || e.nativeEvent.pointerType !== "touch")
              setActive(current => wrap(current + 1));
          }}
          onKeyDown={e => {
            if (!["ArrowLeft", "ArrowRight", "Enter", " "].includes(e.key)) return;
            e.preventDefault();
            setActive(current => wrap(current + (e.key === "ArrowRight" ? -1 : 1)));
          }}
          onTouchStart={e => { touch.current = [e.touches[0].clientX, e.touches[0].clientY]; }}
          onTouchCancel={() => { touch.current = null; }}
          onTouchEnd={e => {
            if (!touch.current) return;
            const dx = e.changedTouches[0].clientX - touch.current[0];
            const dy = e.changedTouches[0].clientY - touch.current[1];
            touch.current = null;
            if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5)
              setActive(current => wrap(current + Math.sign(dx)));
          }}>
          <div className="kx-disc" aria-hidden="true" />
          {features.map(([id], index) => (
            <div className="kx-object" key={id} data-slot={wrap(index - active)}>
              <img alt="" width="720" height="720" decoding="async" fetchPriority="low"
                src={imagesReady ? `/counter/${id}-420.webp` : undefined}
                srcSet={imagesReady ? `/counter/${id}-420.webp 420w, /counter/${id}-720.webp 720w` : undefined}
                sizes="(max-width: 700px) 50vw, 350px" />
            </div>
          ))}
        </div>
        <div className="kx-caption" aria-live={focused ? "polite" : "off"}>
          <h3>{features[active][1]}</h3>
          <p className="lp-body">{features[active][2]}</p>
        </div>
        <div className="kx-status">
          <span className="kx-dots" aria-label={`قابلیت ${(active + 1).toLocaleString("fa-IR")} از ۴`}>
            {features.map(([id], i) => <i key={id} data-current={i === active} />)}
          </span>
          {!reduced && <button type="button" aria-label={paused ? "ادامهٔ گردش خودکار" : "توقف گردش خودکار"}
            onClick={e => { setPaused(!paused); if (e.detail) e.currentTarget.blur(); }}>
            <span aria-hidden="true" className={paused ? "kx-play" : "kx-pause"} />
          </button>}
        </div>
      </div>
    </section>
  );
}
