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
session.say("دو عدد نان");
session.onend();
await new Promise(resolve => setTimeout(resolve, 320));
assert.deepEqual(results, []);
session.say("و سه عدد شیر");
await recognizer.stop();
assert.deepEqual(results, ["دو عدد نان و سه عدد شیر"]);
await recognizer.start(handlers);
session.say("لغو");
session.onend();
await recognizer.cancel();
await new Promise(resolve => setTimeout(resolve, 320));
assert.equal(results.length, 1);
console.log("dictation pause, stop and cancel passed");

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
await android.stop();
assert.equal(results.at(-1), "نان");
await android.cancel();
console.log("native silence and explicit stop passed");
