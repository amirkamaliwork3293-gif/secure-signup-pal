// Run with Node 24: node --test scripts/test-voice-silence.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createDictationRecognizer, createRecognizer } from "../src/lib/voice/speech.ts";

function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 10000 });
  globalThis.window = new EventTarget();
  t.after(() => { delete globalThis.window; });
  const calls = [];
  const handlers = {
    onResult: text => calls.push(text),
    onEnd: () => calls.push("end"),
    onError: () => calls.push("error"),
  };
  return { calls, handlers, tick: ms => t.mock.timers.tick(ms) };
}

test("web pauses reset the deadline and stop flushes the last command exactly once", async t => {
  const { calls, handlers, tick } = setup(t);
  let web;
  window.SpeechRecognition = class {
    start() { web = this; calls.push("start"); this.onstart(); }
    stop() { calls.push("stop"); }
  };
  const mic = createDictationRecognizer();
  await mic.start(handlers);
  tick(3500);
  web.onspeechstart();
  tick(5000);
  const first = Object.assign([{ transcript: "یک" }], { isFinal: true });
  web.onresult({ results: [first] });
  tick(3500);
  web.onresult({ results: [first, [{ transcript: "دو" }]] });
  tick(3999);
  assert.deepEqual(calls, ["start", "یک"]);
  tick(1);
  await mic.stop();
  web.onresult({ results: [first, Object.assign([{ transcript: "دو" }], { isFinal: true })] });
  web.onend();
  tick(10000);
  assert.deepEqual(calls, ["start", "یک", "stop", "دو", "end"]);
});

test("Android natural end never restarts, single-shot voice keeps its own mode", async t => {
  const { calls, handlers, tick } = setup(t);
  window.KamaliVoice = {
    start: () => calls.push("single"),
    startDictation: () => calls.push("dictate"),
    stop: () => calls.push("stop"),
  };
  const mic = createDictationRecognizer();
  await mic.start(handlers);
  window.dispatchEvent(new Event("kamali-native-speech-ready"));
  window.dispatchEvent(new Event("kamali-native-speech-begin"));
  tick(6000);
  window.dispatchEvent(new CustomEvent("kamali-native-speech-result", { detail: { text: "سلام" } }));
  tick(20000);
  const single = createRecognizer();
  await single.start(handlers);
  await single.cancel();
  assert.deepEqual(calls, ["dictate", "سلام", "end", "single", "stop"]);
});

test("legacy Android waits for permission, stops on silence and ignores cancelled callbacks", async t => {
  const { calls, handlers, tick } = setup(t);
  window.KamaliVoice = { start: () => calls.push("start"), stop: () => calls.push("stop") };
  const mic = createDictationRecognizer();
  await mic.start(handlers);
  tick(5000);
  assert.deepEqual(calls, ["start"]);
  window.dispatchEvent(new Event("kamali-native-speech-ready"));
  tick(4000);
  assert.deepEqual(calls, ["start", "stop"]);
  window.dispatchEvent(new CustomEvent("kamali-native-speech-error", { detail: { error: "no-speech" } }));
  tick(15000);
  await mic.start(handlers);
  await mic.cancel();
  window.dispatchEvent(new CustomEvent("kamali-native-speech-result", { detail: { text: "لغو" } }));
  tick(15000);
  assert.deepEqual(calls, ["start", "stop", "error", "end", "start", "stop"]);
});

test("recorder releases the microphone after silence across segment boundaries", async t => {
  const { calls, handlers, tick } = setup(t);
  let level = 0.1;
  navigator.mediaDevices = { getUserMedia: async () => ({
    active: true, getTracks: () => [{ stop: () => calls.push("release") }],
  }) };
  globalThis.AudioContext = class {
    state = "running";
    async resume() {}
    async close() {}
    createMediaStreamSource() { return { connect() {} }; }
    createAnalyser() { return { fftSize: 32, getFloatTimeDomainData: a => a.fill(level) }; }
  };
  globalThis.MediaRecorder = class {
    mimeType = "audio/mp4";
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.onstop(); }
  };
  t.after(() => {
    delete navigator.mediaDevices;
    delete globalThis.AudioContext;
    delete globalThis.MediaRecorder;
  });
  const mic = createDictationRecognizer();
  await mic.start(handlers);
  tick(2000);
  level = 0;
  tick(3900);
  assert.deepEqual(calls, []);
  tick(100);
  await new Promise(resolve => setImmediate(resolve));
  // No audio blobs in this test, so no transcription or command.
  assert.deepEqual(calls, ["release", "error", "end"]);
});

test("manual stop clears the timer and a late final result is still delivered", async t => {
  const { calls, handlers, tick } = setup(t);
  window.KamaliVoice = { start() {}, stop: () => calls.push("stop") };
  const mic = createDictationRecognizer();
  await mic.start(handlers);
  window.dispatchEvent(new Event("kamali-native-speech-ready"));
  tick(500);
  await mic.stop();
  tick(5000);
  window.dispatchEvent(new CustomEvent("kamali-native-speech-result", { detail: { text: "سیب" } }));
  assert.deepEqual(calls, ["stop", "سیب", "end"]);
});
