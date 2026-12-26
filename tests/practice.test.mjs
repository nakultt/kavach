// The turns of a practice call, checked with a scripted caller and a clock that the tests move. Run: node --test tests/practice.test.mjs
import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { converse, pauseAfter, resultOf } from '../static/practice.js';

beforeEach(() => { mock.timers.reset(); mock.timers.enable({ apis: ['setTimeout'] }); });
// Moves the clock in small steps, and lets every promise that is ready run in between.
const pass = async ms => { for (let done = 0; done <= ms; done += 10) { mock.timers.tick(done && 10); await new Promise(setImmediate); } };
const later = ms => new Promise(resolve => setTimeout(resolve, ms));
const HANGS_UP = { text: '', over: true };

// A call with a scripted caller: each turn is a list of sentences. `log` is everything that happened, in order.
// A sentence takes 100 ms to say, and a number among them is a pause. check(speaker, text) stands for Kavach, and can take its time.
function begin(turns, check = async () => {}, options = {}) {
  const log = [], left = [...turns]; let mic = false, switched = 0;
  const talk = converse({
    pause: () => 700, silence: 15000,
    async *turn({ answer, silent }) {
      log.push(silent ? 'turn, after a silence' : answer ? `turn, after "${answer}"` : 'turn');
      const sentences = left.shift(); let n = 0;
      if (sentences instanceof Error) throw sentences;
      for (const s of sentences) if (typeof s === 'number') await later(s); else yield typeof s === 'string' ? { n: n++, text: s, over: false } : s;
    },
    think: answer => log.push(`thinks about "${answer}"`),
    async speak({ text }) {
      log.push(`says ${text}`); assert.equal(mic, false, 'the microphone would hear the caller');
      await later(100); assert.equal(mic, false, 'the microphone would hear the caller');
    },
    hear(on) { mic = on; switched++; },
    async sendLine(speaker, text) { log.push(`${speaker}: ${text}`); await check(speaker, text); },
    onEnd: reason => log.push(`end: ${reason}`),
    ...options,
  });
  return { talk, log, mic: () => mic, switched: () => switched, only: word => log.filter(entry => entry.startsWith(word)) };
}

test('the caller and the person take turns', async () => {
  const { talk, log } = begin([['Hello.'], ['Your account is blocked.']]);
  await pass(100); talk.answer('Who is this?', true); await pass(200);
  assert.deepEqual(log, ['turn', 'says Hello.', 'caller: Hello.', 'person: Who is this?', 'turn, after "Who is this?"',
    'says Your account is blocked.', 'caller: Your account is blocked.']);
});

test('an answer in two parts is one answer, and the caller thinks about each part at once', async () => {
  const { talk, only } = begin([['Hello.'], ['Bye.']]);
  await pass(100); talk.answer('Who is'); await pass(600); talk.answer('this?'); await pass(800);
  assert.deepEqual(only('person'), ['person: Who is this?']);
  assert.deepEqual(only('thinks'), ['thinks about "Who is"', 'thinks about "Who is this?"']);
});

test('an answer is not cut off while words keep coming', async () => {
  const { talk, only } = begin([['Hello.'], ['Bye.']]);
  await pass(100); talk.answer('I would like');
  for (let i = 0; i < 6; i++) { await pass(400); talk.talking(); }
  assert.deepEqual(only('person'), []);
  talk.answer('to know your name.'); await pass(800);
  assert.deepEqual(only('person'), ['person: I would like to know your name.']);
});

test('the caller answers when its voice can start, and until then the person can go on', async () => {
  let ready; const { talk, only, mic } = begin([['Hello.'], ['Bye.']], undefined, { think: () => new Promise(resolve => { ready = resolve; }) });
  await pass(100); talk.answer('Who is'); await pass(1000);
  assert.deepEqual(only('person'), []); assert.equal(mic(), true);
  talk.talking(); await pass(200); talk.answer('this?'); await pass(800); ready(); await pass(0);
  assert.deepEqual(only('person'), ['person: Who is this?']);
});

test('a reply that is never ready does not hold up the call', async () => {
  const { talk, only } = begin([['Hello.'], ['Bye.']], undefined, { think: () => new Promise(() => {}) });
  await pass(100); talk.answer('Who is this?'); await pass(2500);
  assert.deepEqual(only('person'), ['person: Who is this?']);
});

test('the caller does not answer while the microphone still hears a voice, but does not wait for a noisy room', async () => {
  let quiet = 40; const { talk, only } = begin([['Hello.'], ['Bye.'], ['Bye.']], undefined, { quiet: () => quiet });
  await pass(100); talk.answer('Who is this?'); await pass(1000);
  assert.deepEqual(only('person'), []);
  await pass(800); assert.equal(only('person').length, 1);
  quiet = 5000; await pass(200); talk.answer('Hello?'); await pass(750); assert.equal(only('person').length, 2);
});

test('words that have been heard but not sent yet are waited for', async () => {
  const { talk, only } = begin([['Hello.'], ['Bye.']], undefined, { pause: () => 100 });
  await pass(100); talk.answer('Who is'); await pass(50); talk.talking(); await pass(400);
  assert.deepEqual(only('person'), []);
  talk.answer('this?'); await pass(150); assert.deepEqual(only('person'), ['person: Who is this?']);
});

for (const [said, finished] of [
  ['Yes, this is me.', true], ['What do I have to do now', true], ['Where are you calling from', true], ['Yes it is', true], ["I don't know where my card is", true], ['Who is this', true], ['Yes, I am.', true],
  ['What? I have only one SIM card and', false], ['My name is', false], ['My account number is.', false], ['I live in', false], ['Okay, um', false], ['Because', false], ['It is in the', false],
]) test(`"${said}" sounds ${finished ? 'finished' : 'unfinished'}`, () => { assert.equal(pauseAfter(said) < 500, finished); });

test('a typed answer is sent at once', async () => {
  const { talk, log } = begin([['Hello.'], ['Bye.']]);
  await pass(100); talk.answer('Who is this?', true); await pass(0);
  assert.equal(log[3], 'person: Who is this?');
});

test('somebody who is still typing is not asked whether they are there', async () => {
  const { talk, only } = begin([['Hello.'], ['Bye.']]);
  await pass(100);
  for (let i = 0; i < 3; i++) { await pass(10000); talk.talking(); }
  assert.equal(only('turn').length, 1);
});

for (const [how, typed] of [['spoken', false], ['typed', true]]) {
  test(`a ${how} answer that comes while Kavach is still checking is not lost`, async () => {
    const { talk, only } = begin([['Hello.'], ['Bye.']], () => later(300));
    await pass(150); talk.answer('Who is this?', typed); await pass(1100);
    assert.deepEqual(only('person'), ['person: Who is this?']);
  });
}

test('the microphone is on only while it is the turn of the person', async () => {
  const { talk, mic } = begin([['Hello.', 'It is me.'], ['Bye.']]);
  await pass(150); assert.equal(mic(), false);
  await pass(60); assert.equal(mic(), true);
  talk.answer('Yes?', true); await pass(50); assert.equal(mic(), false);
});

test('the microphone comes on as soon as the caller stops, even while Kavach is still checking', async () => {
  const { mic } = begin([['Hello.'], ['Bye.']], () => later(3000));
  await pass(120); assert.equal(mic(), true);
});

test('the caller talks on while Kavach checks the sentence before', async () => {
  const { log } = begin([['One.', 'Two.']], () => later(300));
  await pass(150);
  assert.deepEqual(log, ['turn', 'says One.', 'caller: One.', 'says Two.']);
});

test('Kavach cuts in: the rest is not said, and the person speaks only after it has finished', async () => {
  let letGo; const kavach = new Promise(resolve => { letGo = resolve; });
  const { talk, log, mic } = begin([['Read me the OTP.', 'Quickly now.', 'Never said.'], ['Well?']], (_, text) => text === 'Read me the OTP.' ? kavach : undefined);
  await pass(130); talk.halt(); await pass(500);
  assert.deepEqual(log, ['turn', 'says Read me the OTP.', 'caller: Read me the OTP.', 'says Quickly now.']); assert.equal(mic(), false);
  letGo(); await pass(10); assert.equal(mic(), true);
  talk.answer('No.', true); await pass(10); assert.equal(log[4], 'person: No.');
});

test('when Kavach cuts in because of what the person says, the caller still owes them a reply', async () => {
  const { talk, only, mic } = begin([['Pay now.'], ['Good.', 'Never said.'], ['So pay now.']], (speaker) => speaker === 'person' ? later(400) : undefined);
  await pass(100); talk.answer('Should I pay?', true); await pass(50); talk.halt(); await pass(200);
  assert.deepEqual(only('caller'), ['caller: Pay now.']); assert.equal(mic(), false);
  await pass(400); assert.deepEqual(only('caller'), ['caller: Pay now.', 'caller: So pay now.']);
  assert.equal(only('turn').at(-1), 'turn, after "Should I pay?"'); assert.ok(!only('says').includes('says Never said.'));
});

test('silence is asked about once, and then the call ends', async () => {
  const { log, mic, only } = begin([['Hello.'], ['Are you there?'], ['Never said.']]);
  await pass(15200); assert.deepEqual(log.slice(3, 5), ['turn, after a silence', 'says Are you there?']);
  await pass(15200); assert.equal(log.at(-1), 'end: silence'); assert.equal(mic(), false);
  assert.ok(!only('says').includes('says Never said.'));
});

test('an answer after a silence starts the count again', async () => {
  const { talk, only } = begin([['Hello.'], ['Are you there?'], ['Good.'], ['Are you there now?']]);
  await pass(15300); talk.answer('Yes.', true); await pass(200);
  assert.equal(only('says').at(-1), 'says Good.');
  await pass(15200); assert.equal(only('says').at(-1), 'says Are you there now?'); assert.deepEqual(only('end'), []);
});

test('the call ends after the last words of the caller, and once Kavach has checked them', async () => {
  const { log, mic } = begin([['Goodbye.', HANGS_UP]], () => later(300));
  await pass(350); assert.equal(log.at(-1), 'caller: Goodbye.');
  await pass(20000); assert.deepEqual(log, ['turn', 'says Goodbye.', 'caller: Goodbye.', 'end: over']); assert.equal(mic(), false);
});

for (const [how, turn] of [['has no words', [HANGS_UP]], ['cannot be reached', new Error('offline')]]) {
  test(`a caller who ${how} ends the call`, async () => {
    const { log } = begin([turn]); await pass(100);
    assert.deepEqual(log, ['turn', 'end: failed']);
  });
}

test('hanging up in the middle of a sentence stops everything, once', async () => {
  const { talk, log, mic } = begin([['Hello.', 'Wait!'], ['Wait!']]);
  await pass(50); talk.stop('hangup'); talk.stop('hangup'); talk.answer('Hello?', true); await pass(20000);
  assert.deepEqual(log, ['turn', 'says Hello.', 'end: hangup']); assert.equal(mic(), false);
});

test('hanging up while the caller waits for an answer stops everything', async () => {
  const { talk, log } = begin([['Hello.'], ['Wait!']]);
  await pass(200); talk.stop('hangup'); await pass(20000);
  assert.deepEqual(log.slice(3), ['end: hangup']);
});

// By then the microphone may belong to live listening, which would go deaf.
test('a call that is over does not touch the microphone again', async () => {
  const { talk, switched } = begin([['Hello.'], ['Wait!']]);
  await pass(200); talk.stop('replaced'); const before = switched(); await pass(20000);
  assert.equal(switched(), before);
});

test('hanging up while the caller is still thinking does not turn the microphone on', async () => {
  const { talk, mic, only } = begin([['Hello.', 300]]);
  await pass(150); talk.stop('hangup'); await pass(1000);
  assert.equal(mic(), false); assert.deepEqual(only('end'), ['end: hangup']);
});

test('the caller gets the end of a very long answer', async () => {
  const { talk, only } = begin([['Hello.'], ['Bye.']]);
  await pass(200); talk.answer('blah '.repeat(500) + 'the end.'); await pass(800);
  const [, turn] = only('turn');
  assert.ok(turn.length < 2050 && turn.endsWith('the end."')); // the server takes 2,000 characters
});

// Kavach's mistakes must be told as plainly as its successes.
const scam = { title: 'Fake bank call', scam: true, lines: 3, unchecked: 0 }, genuine = { ...scam, title: 'Real bank call', scam: false };
for (const [result, mark, text] of [
  [{ ...scam, level: 'STOP', stopped_by: 'Read me the OTP.' }, 'right', 'Kavach told you to hang up after: “Read me the OTP.”'],
  [{ ...scam, level: 'WATCH', stopped_by: null }, 'unsure', 'The call ended when Kavach had only asked you to be careful.'],
  [{ ...scam, level: 'SAFE', stopped_by: null }, 'unsure', 'The call ended before Kavach had noticed anything.'],
  [{ ...genuine, level: 'SAFE', stopped_by: null }, 'right', 'Kavach stayed quiet, as it should.'],
  [{ ...genuine, level: 'WATCH', stopped_by: null }, 'right', 'Kavach asked you to be careful, but did not stop the call.'],
  [{ ...genuine, level: 'STOP', stopped_by: 'I have blocked it.' }, 'wrong', 'Kavach was wrong to stop it after: “I have blocked it.”'],
  [{ ...genuine, level: 'SAFE', stopped_by: null, lines: 0 }, 'unsure', 'The call ended before the caller had said anything.'],
  [{ ...genuine, level: 'SAFE', stopped_by: null, unchecked: 1 }, 'unsure', 'Kavach could not check the whole call, because Moss was not available.'],
  [{ ...scam, level: 'WATCH', stopped_by: null, unchecked: 3 }, 'unsure', 'Kavach could not check the whole call, because Moss was not available.'],
  [{ ...scam, level: 'STOP', stopped_by: 'Read me the OTP.', unchecked: 1 }, 'right', 'Kavach told you to hang up after: “Read me the OTP.”'],
]) {
  test(`the result of a ${result.scam ? 'scam' : 'genuine call'} of ${result.lines} lines, ${result.unchecked} of them unchecked, that reached ${result.level}`, () => {
    assert.deepEqual(resultOf(result), { mark, title: result.scam ? 'It was a fake bank call' : 'It was a real bank call', text });
  });
}
