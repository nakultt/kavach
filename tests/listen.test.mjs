// Live listening, checked with a scripted speech engine. Run: node --test tests/listen.test.mjs
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

let engines;
class Engine {
  constructor() { engines.push(this); }
  start() { this.on = true; }
  abort() { if (this.on) { this.on = false; setTimeout(() => this.onend(), 1); } }
  // Each part is [text, isFinal]. Chrome sends the whole session again each time, split at a moving point.
  hear(...parts) { this.onresult({ resultIndex: 0, results: parts.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal })) }); }
}
globalThis.window = { webkitSpeechRecognition: Engine };
const { listen } = await import('../static/listen.js');
const wait = ms => new Promise(r => setTimeout(r, ms));
let ear, lines, drafts, words, stopped;
beforeEach(() => {
  engines = []; lines = []; drafts = []; words = []; stopped = null;
  ear = listen({ lang: 'en-IN', onLine: t => lines.push(t), onDraft: t => drafts.push(t), onWords: t => words.push(t), onStop: r => { stopped = r; } });
});
afterEach(() => ear.stop());

test('a line is drafted at once and sent when the words settle', async () => {
  engines[0].hear(['you are under digital arrest', false]);
  await wait(250); assert.deepEqual([drafts, lines], [['you are under digital arrest'], []]);
  await wait(350); assert.deepEqual(lines, ['you are under digital arrest']);
});
test('no word is lost when the browser moves words between results', async () => {
  engines[0].hear(['good morning', false], ['sir how are', false]); await wait(560);
  engines[0].hear(['good morning sir how are you', false], ['tell me the', false]);
  engines[0].hear(['good morning sir how are you', true], ['tell me the OTP now', true]);
  assert.equal(lines.join(' '), 'good morning sir how are you tell me the OTP now');
});
test('words the browser takes back do not swallow later ones', () => {
  engines[0].hear(['share the code please', true]); engines[0].hear(['share the', false]);
  engines[0].hear(['share the money today', true]);
  assert.deepEqual(lines, ['share the code please', 'money today']);
});
test('long speech is split, not cut', () => {
  const words = Array.from({ length: 150 }, (_, i) => 'word' + i);
  engines[0].hear([words.join(' '), true]);
  assert.ok(lines.length > 1 && lines.every(l => l.length <= 400)); assert.equal(lines.join(' '), words.join(' '));
});
test('it keeps listening after a silence and stops hearing itself', async () => {
  engines[0].on = false; engines[0].onerror({ error: 'no-speech' }); engines[0].onend(); await wait(130);
  assert.equal(engines.length, 2); assert.equal(stopped, null);
  ear.mute(); await wait(130); assert.equal(engines.length, 2); assert.equal(engines[1].on, false);
  ear.unmute(); assert.equal(engines.length, 3);
});
test('words are reported as they come, without the ones that were sent', () => {
  engines[0].hear(['share', false]); engines[0].hear(['share the code', true]); engines[0].hear(['share the code', true], ['now', false]);
  assert.deepEqual(words, ['share', 'share the code', 'now']);
});
test('a conversation can ask for its lines sooner', async () => {
  const early = [], quick = listen({ lang: 'en-IN', settle: 200, onLine: t => early.push(t), onDraft() {}, onStop() {} });
  engines[1].hear(['who is this', false]); await wait(260);
  assert.deepEqual(early, ['who is this']); quick.stop();
});
test('switching the microphone off and on quickly does not start it twice', async () => {
  ear.mute(); ear.unmute(); await wait(150);
  assert.equal(engines.length, 2); assert.equal(engines[1].on, true);
});
test('a blocked microphone is reported', () => { engines[0].onerror({ error: 'not-allowed' }); assert.equal(stopped, 'not-allowed'); });
