import assert from "node:assert/strict";
import { createDictationRecognizer } from "../src/lib/voice/speech.ts";

let session;
class Recognition {
  constructor() { session = this; }
  start() {}
  stop() { this.onend(); }
  say(text) {
    this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
  }
}
globalThis.window = { SpeechRecognition: Recognition };
const recognizer = createDictationRecognizer();
const results = [];
const handlers = { onResult: text => results.push(text), onError: assert.fail };
await recognizer.start(handlers);
assert.equal(session.continuous, true);
const result = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });
const salt = result("پنج تا نمک پاش", true);
session.onresult({ resultIndex: 0, results: [result("پنج تا نمک", false)] });
assert.deepEqual(results, []);
session.onresult({ resultIndex: 0, results: [salt] });
assert.deepEqual(results, ["پنج تا نمک پاش"]);
session.onresult({ resultIndex: 1, results: [salt, result("دو عدد", false)] });
session.onresult({ resultIndex: 1, results: [salt, result("دو عدد نان", true)] });
assert.deepEqual(results, ["پنج تا نمک پاش", "دو عدد نان"]);
session.onend();
await new Promise(resolve => setTimeout(resolve, 320));
session.say("دو عدد نان");
await recognizer.stop();
assert.deepEqual(results, ["پنج تا نمک پاش", "دو عدد نان", "دو عدد نان"]);
await recognizer.start(handlers);
session.onresult({ resultIndex: 0, results: [result("لغو", false)] });
await recognizer.cancel();
assert.equal(results.length, 3);
console.log("live web commands, cumulative results, restart, stop and cancel passed");

const native = new EventTarget();
globalThis.window = native;
let starts = 0;
native.KamaliVoice = { start() { starts++; }, stop() {} };
const android = createDictationRecognizer();
await android.start(handlers);
native.dispatchEvent(new CustomEvent("kamali-native-speech-error", { detail: { error: "صدایی شنیده نشد" } }));
await new Promise(resolve => setTimeout(resolve, 320));
assert.equal(starts, 2);
native.dispatchEvent(new CustomEvent("kamali-native-speech-result", { detail: { text: "نان" } }));
assert.equal(results.at(-1), "نان");
const beforeStop = results.length;
await android.stop();
assert.equal(results.length, beforeStop);
await android.cancel();
console.log("native silence and explicit stop passed");

// Exercise the MediaRecorder fallback without sending audio to a real service.
const { registerHooks } = await import("node:module");
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./stt.functions" && context.parentURL?.endsWith("/voice/speech.ts")) {
      return { shortCircuit: true, url: "data:text/javascript,export const transcribeAudio=async()=>({ok:true,text:'recorded command'})" };
    }
    return next(specifier, context);
  },
});
globalThis.window = {};
let released = false;
let loud = true;
let startsRecording = 0;
const stream = { active: true, getTracks: () => [{ stop() { released = true; } }] };
Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => stream }, configurable: true });
globalThis.AudioContext = class {
  state = "running";
  createAnalyser() { return { fftSize: 64, getFloatTimeDomainData: data => data.fill(loud ? 0.1 : 0) }; }
  createMediaStreamSource() { return { connect() {} }; }
  async resume() {}
  async close() {}
};
globalThis.MediaRecorder = class {
  mimeType = "audio/webm";
  start() { this.state = "recording"; startsRecording++; }
  stop() {
    this.state = "inactive";
    this.ondataavailable({ data: new Blob([new Uint8Array(2000)]) });
    queueMicrotask(() => this.onstop());
  }
};
const recording = createDictationRecognizer();
let ended = false;
await recording.start({ ...handlers, onEnd() { ended = true; } });
await new Promise(resolve => setTimeout(resolve, 220));
loud = false;
await new Promise(resolve => setTimeout(resolve, 1350));
assert.equal(results.at(-1), "recorded command");
assert.equal(startsRecording, 2);
assert.equal(ended, false);
assert.equal(released, false);
const beforeRecordingStop = results.length;
await recording.stop();
await new Promise(resolve => setTimeout(resolve, 10));
assert.equal(results.length, beforeRecordingStop);
assert.equal(ended, true);
assert.equal(released, true);
hook.deregister();
console.log("recording fallback executes during capture, releases the mic on stop");
