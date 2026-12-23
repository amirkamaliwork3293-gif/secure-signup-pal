/**
 * موتور «ثبت صوتی» — بازسازی کامل (نسخه‌ی ۲).
 *
 * تصمیم معماری: تشخیص گفتار کاملاً روی خود دستگاه انجام می‌شود، نه با ضبط و
 * ارسال فایل صوتی به یک سرور. این یعنی:
 *   - هیچ کلید API و هیچ سروری لازم نیست → خطای «سرویس تشخیص گفتار فعال
 *     نشده است» برای همیشه از بین می‌رود.
 *   - سریع‌تر است: بدون آپلود فایل صوتی، متن مستقیم و آنی برمی‌گردد.
 *   - در وب: از Web Speech API مرورگر استفاده می‌شود (رایگان، داخل Chrome/Edge/Safari).
 *   - در اپلیکیشن اندروید (APK): از android.speech.SpeechRecognizer (همان
 *     موتور گوگل که کیبورد صوتی اندروید هم از آن استفاده می‌کند) از طریق پل
 *     نیتیو KamaliVoice استفاده می‌شود — نتیجه، متن آماده است، نه صدای خام.
 *
 * اگر هیچ‌کدام در دسترس نبود (مرورگر قدیمی/بدون میکروفون)، حالت ورود دستی
 * متن در صفحه‌ی ثبت صوتی همیشه به‌عنوان جایگزین در دسترس است.
 */

export type SpeechEngine = "native" | "web" | "record" | "none";

const SILENCE_MS = 4000;

export type StartHandlers = {
  onActivity?: () => void;
  onSpeechStart?: () => void;
  onPartial?: (text: string) => void;
  onResult: (text: string) => void;
  onError: (message: string) => void;
  onUnavailable?: (message: string) => void;
  onEnd?: () => void;
};

export type Recognizer = {
  engine: SpeechEngine;
  isSupported: boolean;
  start: (handlers: StartHandlers) => Promise<void>;
  stop: () => Promise<void>;
  cancel?: () => Promise<void>;
};

const MIC_DENIED_MSG = "اجازه میکروفون داده نشد. یک‌بار دیگر دکمه میکروفون را بزنید و اجازه را تأیید کنید.";
const MIC_MISSING_MSG = "میکروفون در دسترس نیست. لطفاً دسترسی میکروفون اپلیکیشن/مرورگر را از تنظیمات فعال کنید.";
const MIC_TIMEOUT_MSG =
  "میکروفون پاسخ نداد. از «تنظیمات گوشی ← برنامه‌ها ← KAMIX ← مجوزها» دسترسی میکروفون را فعال کنید، سپس دوباره امتحان کنید.";
const NO_SPEECH_MSG = "صدایی شنیده نشد. دکمه را بزنید، واضح و نزدیک به گوشی صحبت کنید.";

function notifyUnavailable(h: StartHandlers, message: string) {
  if (h.onUnavailable) h.onUnavailable(message);
  else h.onError(message);
}

// ─── پل نیتیو (KamaliVoice) — تشخیص گفتار روی خود اندروید ────────────────────

type NativeSpeechBridge = { startDictation?: () => void; start?: () => void; stop?: () => void };

function nativeBridge(): NativeSpeechBridge | null {
  if (typeof window === "undefined") return null;
  const b = (window as unknown as { KamaliVoice?: NativeSpeechBridge }).KamaliVoice;
  return b && typeof b.start === "function" && typeof b.stop === "function" ? b : null;
}

type NativeSpeechEvent = CustomEvent<{ text?: string; error?: string }>;

function createNativeRecognizer(continuous: boolean): Recognizer {
  let resultListener: ((ev: Event) => void) | null = null;
  let partialListener: ((ev: Event) => void) | null = null;
  let errorListener: ((ev: Event) => void) | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

  let handlers: StartHandlers | undefined;
  const begin = () => handlers?.onSpeechStart?.();
  const ready = () => {
    handlers?.onActivity?.();
    if (timeoutTimer) clearTimeout(timeoutTimer);
  };

  const removeListeners = () => {
    if (typeof window === "undefined") return;
    handlers = undefined;
    window.removeEventListener("kamali-native-speech-begin", begin);
    window.removeEventListener("kamali-native-speech-ready", ready);
    if (resultListener) window.removeEventListener("kamali-native-speech-result", resultListener);
    if (partialListener) window.removeEventListener("kamali-native-speech-partial", partialListener);
    if (errorListener) window.removeEventListener("kamali-native-speech-error", errorListener);
    resultListener = null;
    partialListener = null;
    errorListener = null;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };

  return {
    engine: "native",
    isSupported: true,
    start: async (h) => {
      const b = nativeBridge();
      if (!b) {
        notifyUnavailable(h, MIC_MISSING_MSG);
        h.onEnd?.();
        return;
      }
      removeListeners();

      handlers = h;
      window.addEventListener("kamali-native-speech-begin", begin);
      partialListener = (ev: Event) => {
        const text = (ev as NativeSpeechEvent).detail?.text ?? "";
        if (text) {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          h.onPartial?.(text);
        }
      };
      resultListener = (ev: Event) => {
        removeListeners();
        const text = ((ev as NativeSpeechEvent).detail?.text ?? "").trim();
        if (text) h.onResult(text);
        else h.onError(NO_SPEECH_MSG);
        h.onEnd?.();
      };
      errorListener = (ev: Event) => {
        removeListeners();
        const msg = (ev as NativeSpeechEvent).detail?.error || MIC_MISSING_MSG;
        if (/permission|denied|اجازه/i.test(msg)) notifyUnavailable(h, MIC_DENIED_MSG);
        else if (/no.?match|no.?speech|چیزی شنیده نشد|صدایی شنیده نشد/i.test(msg)) h.onError(NO_SPEECH_MSG);
        else notifyUnavailable(h, msg);
        h.onEnd?.();
      };

      window.addEventListener("kamali-native-speech-ready", ready);
      window.addEventListener("kamali-native-speech-result", resultListener);
      window.addEventListener("kamali-native-speech-partial", partialListener);
      window.addEventListener("kamali-native-speech-error", errorListener);

      // اگر به هر دلیلی (مثلاً مجوز گیر کرد و کاربر دیالوگ را بست) هیچ رویدادی
      // برنگردد، حداکثر ۱۲ ثانیه بعد پیام روشن نشان می‌دهیم؛ نه سکوت بی‌پایان.
      timeoutTimer = setTimeout(() => {
        removeListeners();
        notifyUnavailable(h, MIC_TIMEOUT_MSG);
        h.onEnd?.();
      }, 12000);

      try {
        if (continuous && b.startDictation) b.startDictation();
        else b.start?.();
      } catch (e) {
        removeListeners();
        h.onError("میکروفون شروع نشد: " + String((e as Error)?.message ?? e));
        h.onEnd?.();
      }
    },
    cancel: async () => {
      removeListeners();
      nativeBridge()?.stop?.();
    },
    stop: async () => {
      const b = nativeBridge();
      try {
        b?.stop?.();
      } catch {
        /* ignore */
      }
    },
  };
}

// ─── Web Speech API — تشخیص گفتار داخل مرورگر ─────────────────────────────────

type WebSpeechRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onstart?: () => void;
  onspeechstart?: () => void;
  onspeechend?: () => void;
  onresult:
    | ((e: {
        resultIndex: number;
        results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
      }) => void)
    | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};

function webSpeechCtor(): (new () => WebSpeechRecognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => WebSpeechRecognition;
    webkitSpeechRecognition?: new () => WebSpeechRecognition;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function createWebSpeechRecognizer(continuous: boolean): Recognizer {
  const Ctor = webSpeechCtor();
  let rec: WebSpeechRecognition | null = null;
  return {
    engine: "web",
    isSupported: !!Ctor,
    start: async (h) => {
      if (!Ctor) return notifyUnavailable(h, MIC_MISSING_MSG);
      try {
        rec = new Ctor();
        rec.lang = "fa-IR";
        rec.continuous = continuous;
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        let delivered = 0;
        let finalText = "";
        rec.onstart = rec.onspeechend = h.onActivity;
        rec.onspeechstart = h.onSpeechStart;
        rec.onresult = (e) => {
          const fresh: string[] = [];
          finalText = "";
          let interim = "";
          for (let i = 0; i < e.results.length; i++) {
            const r = e.results[i];
            const txt = r[0]?.transcript ?? "";
            if (r.isFinal) {
              finalText = (finalText + " " + txt).trim();
              if (continuous && i >= delivered) {
                fresh.push(txt);
                delivered = i + 1;
              }
            } else interim += " " + txt;
          }
          const preview = continuous ? interim.trim() : (finalText + " " + interim).trim();
          if (preview) h.onPartial?.(preview);
          const command = fresh.join(" ").trim();
          if (command) h.onResult(command);
        };
        rec.onerror = (e) => {
          if (e.error === "not-allowed" || e.error === "service-not-allowed") notifyUnavailable(h, MIC_DENIED_MSG);
          else if (e.error === "no-speech") h.onError(NO_SPEECH_MSG);
          else h.onError("خطا در تشخیص گفتار. دوباره تلاش کنید.");
        };
        rec.onend = () => {
          if (!continuous && finalText.trim()) h.onResult(finalText.trim());
          h.onEnd?.();
        };
        rec.start();
      } catch {
        notifyUnavailable(h, MIC_MISSING_MSG);
        h.onEnd?.();
      }
    },
    stop: async () => {
      try {
        rec?.stop();
      } catch {
        /* ignore */
      }
    },
  };
}

// ─── انتخاب موتور ─────────────────────────────────────────────────────────────

// ─── ضبط + رونویسی سروری (مخصوص iOS / سافاری) ────────────────────────────────

/** آیا دستگاه iOS/iPadOS است؟ (سافاری، کروم iOS، وب‌ویو iOS همگی WebKit هستند) */
export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const iOSClassic = /iPad|iPhone|iPod/.test(ua);
  const iPadOS13Plus = /Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1;
  return iOSClassic || iPadOS13Plus;
}

function pickMimeType(): string {
  const candidates = ["audio/mp4", "audio/aac", "audio/webm;codecs=opus", "audio/webm"];
  const MR = (globalThis as unknown as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
  if (!MR || typeof MR.isTypeSupported !== "function") return "";
  for (const t of candidates) if (MR.isTypeSupported(t)) return t;
  return "";
}

function extFromMime(mime: string): string {
  if (mime.includes("mp4") || mime.includes("aac") || mime.includes("m4a")) return "m4a";
  if (mime.includes("webm")) return "webm";
  if (mime.includes("mpeg")) return "mp3";
  if (mime.includes("wav")) return "wav";
  return "m4a";
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < buf.length; i += CH) {
    bin += String.fromCharCode(...buf.subarray(i, i + CH));
  }
  return btoa(bin);
}

/**
 * موتور «ضبط و رونویسی» — برای iPhone/iPad که Web Speech API در آن‌ها یا وجود
 * ندارد یا عملاً کار نمی‌کند. صدا با MediaRecorder ضبط و برای رونویسی به سرور
 * (Lovable AI) فرستاده می‌شود. این مسیر کاملاً مستقل از مسیر اندروید/نیتیو است.
 */
function createRecordingRecognizer(continuous: boolean): Recognizer {
  let generation = 0;
  let recorder: MediaRecorder | undefined;
  let stream: MediaStream | undefined;
  let context: AudioContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopping = false;
  let pending: StartHandlers | undefined;
  let awaitingPermission = false;

  const release = () => {
    clearInterval(timer);
    if (context) void context.close().catch(() => {});
    context = undefined;
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    recorder = undefined;
  };

  return {
    engine: "record",
    isSupported: true,
    async start(h) {
      const session = ++generation;
      const active = () => session === generation;
      stopping = false;
      pending = h;
      awaitingPermission = true;
      let queue = Promise.resolve();
      const fail = (message: string) => {
        if (!active()) return;
        ++generation;
        pending = undefined;
        release();
        h.onError(message);
        h.onEnd?.();
      };
      try {
        // Safari may only unlock Web Audio during the microphone button gesture.
        const Context = globalThis.AudioContext ??
          (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (continuous && Context) {
          context = new Context();
          void context.resume().catch(() => {});
        }
        const acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!active()) {
          acquired.getTracks().forEach(track => track.stop());
          return;
        }
        awaitingPermission = false;
        stream = acquired;
        const mime = pickMimeType();
        const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        recorder = rec;
        const format = extFromMime(rec.mimeType || mime);
        let chunks: Blob[] = [];
        let lastVoice = 0;
        let lastActivity = Date.now();
        let meter: AnalyserNode | undefined;
        if (context) {
          meter = context.createAnalyser();
          context.createMediaStreamSource(stream).connect(meter);
        }
        rec.ondataavailable = ev => {
          if (ev.data.size) chunks.push(ev.data);
        };
        rec.onerror = () => fail("ضبط صدا متوقف شد. میکروفون را دوباره روشن کنید.");
        rec.onstop = () => {
          if (!active()) return;
          const blob = new Blob(chunks, { type: rec.mimeType || mime });
          chunks = [];
          const final = stopping || !continuous || !stream?.active;
          const hasSpeech = lastVoice > 0 || !meter || context?.state !== "running";
          lastVoice = 0;
          if (final) release();
          else {
            // Each utterance is a complete audio file. Keep capturing while it uploads.
            try { rec.start(); }
            catch { fail(MIC_MISSING_MSG); return; }
          }
          queue = queue.then(async () => {
            if (!active()) return;
            if (hasSpeech && blob.size >= 1500) {
              const { transcribeAudio } = await import("./stt.functions");
              const audioBase64 = await blobToBase64(blob);
              if (!active()) return;
              const res = await transcribeAudio({ data: { audioBase64, format, language: "fa" } });
              if (!active()) return;
              if (!res.ok) { fail(res.error); return; }
              if (res.text.trim()) h.onResult(res.text.trim());
              else if (!continuous) h.onError(NO_SPEECH_MSG);
            } else if (!continuous) h.onError(NO_SPEECH_MSG);
            if (final) {
              pending = undefined;
              h.onEnd?.();
            }
          }).catch(() => fail("ارتباط با سرویس تشخیص گفتار برقرار نشد."));
        };
        rec.start();
        if (meter) {
          const analyser = meter;
          const samples = new Float32Array(analyser.fftSize);
          timer = setInterval(() => {
            if (rec.state !== "recording" || context?.state !== "running") return;
            analyser.getFloatTimeDomainData(samples);
            const level = Math.sqrt(samples.reduce((sum, n) => sum + n * n, 0) / samples.length);
            const now = Date.now();
            if (level > 0.012) lastVoice = lastActivity = now;
            // Keep the silence deadline across uploads on the same live stream.
            if (now - lastActivity >= SILENCE_MS) {
              stopping = true;
              rec.stop();
            } else if (lastVoice && now - lastVoice >= 1000) rec.stop();
          }, 100);
        }
      } catch (e) {
        if (!active()) return;
        release();
        pending = undefined;
        notifyUnavailable(h, (e as Error).name === "NotAllowedError" ? MIC_DENIED_MSG : MIC_MISSING_MSG);
        h.onEnd?.();
      }
    },
    async stop() {
      stopping = true;
      if (recorder?.state === "recording") recorder.stop();
      else if (awaitingPermission && pending) {
        ++generation;
        const h = pending;
        pending = undefined;
        release();
        h.onEnd?.();
      }
    },
    async cancel() {
      ++generation;
      pending = undefined;
      if (recorder?.state === "recording") recorder.stop();
      release();
    },
  };
}

export function detectEngine(): SpeechEngine {
  if (nativeBridge()) return "native";
  // iOS: Web Speech API یا نیست یا ناپایدار است → مسیر ضبط + رونویسی سروری
  if (
    isIOS() &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof (globalThis as unknown as { MediaRecorder?: unknown }).MediaRecorder !== "undefined"
  ) {
    return "record";
  }
  if (webSpeechCtor()) return "web";
  // مرورگرهای بدون Web Speech (مثل فایرفاکس) هم می‌توانند ضبط کنند
  if (
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof (globalThis as unknown as { MediaRecorder?: unknown }).MediaRecorder !== "undefined"
  ) {
    return "record";
  }
  return "none";
}

export function createRecognizer(continuous = false): Recognizer {
  const engine = detectEngine();
  if (engine === "native") return createNativeRecognizer(continuous);
  if (engine === "record") return createRecordingRecognizer(continuous);
  if (engine === "web") return createWebSpeechRecognizer(continuous);
  return {
    engine: "none",
    isSupported: false,
    start: async (h) => notifyUnavailable(h, MIC_MISSING_MSG),
    stop: async () => {},
  };
}

// One user gesture starts one recognition session. Restarting after onEnd
// repeatedly triggers the system microphone tone on Android.
export function createDictationRecognizer(): Recognizer & { cancel: () => Promise<void> } {
  const engine = createRecognizer(true);
  let generation = 0;
  let finishing = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stop = async () => {
    if (finishing) return;
    finishing = true;
    clearTimeout(idle);
    await engine.stop(); // Allow the engine to deliver the final transcript.
  };
  return {
    ...engine,
    stop,
    async start(h) {
      const current = ++generation;
      clearTimeout(idle);
      finishing = false;
      let heard = false;
      let failed = false;
      const active = () => current === generation;
      const activity = () => {
        // Recorded audio uses the local level meter, never server response time.
        if (!active() || finishing || engine.engine === "record") return;
        clearTimeout(idle);
        idle = setTimeout(() => {
          if (active()) void stop();
        }, SILENCE_MS);
      };
      await engine.start({
        onActivity: activity,
        onSpeechStart() {
          // A slow first transcript is not silence. Android handles the pause
          // after speech itself; web results and speechend rearm the deadline.
          if (active()) clearTimeout(idle);
        },
        onPartial(value) {
          if (!active()) return;
          if (engine.engine !== "native" || !nativeBridge()?.startDictation) activity();
          else clearTimeout(idle);
          h.onPartial?.(value);
        },
        onResult(value) {
          if (!active() || failed || !value.trim()) return;
          activity();
          heard = true;
          h.onResult(value.trim());
        },
        onError(message) {
          if (!active() || message === NO_SPEECH_MSG) return;
          failed = true;
          clearTimeout(idle);
          h.onError(message);
        },
        onUnavailable(message) {
          if (!active()) return;
          failed = true;
          clearTimeout(idle);
          notifyUnavailable(h, message);
        },
        onEnd() {
          if (!active()) return;
          ++generation;
          finishing = true;
          clearTimeout(idle);
          if (!failed && !heard) h.onError(NO_SPEECH_MSG);
          h.onEnd?.();
        },
      });
    },
    async cancel() {
      ++generation;
      finishing = true;
      clearTimeout(idle);
      if (engine.cancel) await engine.cancel();
      else await engine.stop();
    },
  };
}
