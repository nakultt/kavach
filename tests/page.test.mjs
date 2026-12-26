// The real page in a hidden browser, with a scripted Moss, speech engine and voice (see page_server.py).
// It needs Edge or Chrome, and is skipped without one. Run: node --test tests/page.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const there = paths => paths.find(existsSync);
const BROWSER = process.env.BROWSER_PATH || there([
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']);
const PYTHON = process.env.PYTHON || there(['.venv/Scripts/python.exe', '.venv/bin/python']) || 'python';
const options = { skip: !BROWSER && 'no Edge or Chrome here' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// In the page: a speech engine that hears what the test says, a quick voice, and a note of every call that is started.
const STAND_INS = `
  window.engines = []; window.started = [];
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    constructor() { engines.push(this); }
    start() { this.on = true; }
    abort() { if (this.on) { this.on = false; setTimeout(() => this.onend?.(), 1); } }
    hear(text) { this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] }); }
  };
  navigator.mediaDevices.getUserMedia = () => new Promise(yes => { (window.questions ??= []).push(() => yes(new MediaStream())); if (!window.slowToAllow) questions.at(-1)(); });
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  let speaking;
  Object.defineProperty(window, 'speechSynthesis', { value: {
    getVoices: () => [{ name: 'A Natural', lang: 'en-IN' }, { name: 'B Natural', lang: 'en-IN' }],
    speak(said) { speaking = said; said.timer = setTimeout(() => said.onend?.({}), 30); },
    cancel() { if (speaking) { clearTimeout(speaking.timer); setTimeout(() => speaking.onerror?.({}), 1); } } } });
  HTMLMediaElement.prototype.play = function () { setTimeout(() => this.onended?.({}) ?? this.dispatchEvent(new Event('ended')), 30); return Promise.resolve(); };
  const real = window.fetch;
  window.fetch = (path, request) => { if (path === '/api/calls') started.push(JSON.parse(request.body)); return real(path, request); };
`;

let server, browser, profile, socket, address, count = 0;
const answers = new Map();
const tell = (method, params = {}) => new Promise(resolve => { answers.set(++count, resolve); socket.send(JSON.stringify({ id: count, method, params })); });
async function js(code) {
  const { result } = await tell('Runtime.evaluate', { expression: `(() => { ${code} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
  return result.result.value;
}
async function until(what, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await js(`return Boolean(${what})`)) return;
  assert.fail(`Not in ${ms} ms: ${what}. The page says: ${await js("return document.querySelector('main').innerText")}`);
}
const press = async (key, code, text = key) => { for (const type of ['keyDown', 'keyUp']) await tell('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode: code, ...(type === 'keyDown' && { text }) }); };
const says = id => js(`return document.getElementById('${id}').textContent`);
const hidden = id => js(`return document.getElementById('${id}').hidden`);
const myTurn = () => until("document.getElementById('to').textContent.startsWith('Your turn')");
const type = text => js(`document.getElementById('text').value = ${JSON.stringify(text)}; document.getElementById('say').requestSubmit()`);
const practise = (who, voice = false) => js(`document.getElementById('practice').click(); document.querySelector('[name=caller][value="${who}"]').checked = true;
  document.getElementById('by-voice').checked = ${voice}; document.querySelector('#practise [value=yes]').click()`);

before(async () => {
  if (!BROWSER) return;
  server = spawn(PYTHON, ['tests/page_server.py'], { stdio: ['ignore', 'pipe', 'inherit'] });
  address = 'http://127.0.0.1:' + await new Promise((ready, fail) => {
    server.stdout.once('data', port => ready(String(port).trim()));
    server.once('exit', () => fail(new Error(`The test server did not start with ${PYTHON}. Set PYTHON to the Python that has Kavach's packages.`)));
  });
  profile = mkdtempSync(join(tmpdir(), 'kavach-page-'));
  browser = spawn(BROWSER, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1536,860', '--no-first-run', '--mute-audio', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const port = await new Promise((ready, fail) => {
    browser.stderr.on('data', text => { const found = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(text); if (found) ready(found[1]); });
    browser.once('exit', () => fail(new Error(`${BROWSER} did not start.`)));
  });
  let tab;
  while (!tab) { await sleep(50); tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(({ type }) => type === 'page'); }
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  socket.onmessage = ({ data }) => { const message = JSON.parse(data); answers.get(message.id)?.(message); answers.delete(message.id); };
  await new Promise(resolve => { socket.onopen = resolve; });
  await tell('Page.enable'); await tell('Page.addScriptToEvaluateOnNewDocument', { source: STAND_INS });
});
after(async () => {
  socket?.close(); server?.kill();
  if (browser?.exitCode === null) { const gone = new Promise(resolve => browser.once('exit', resolve)); browser.kill(); await gone; await sleep(200); }
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
async function open() {
  await tell('Page.navigate', { url: 'about:blank' }); await tell('Page.navigate', { url: address });
  await until("window.engines && document.querySelector('.pick button') && document.readyState === 'complete'");
}
beforeEach(async () => { if (BROWSER) await open(); });

test('live listening that is started from a practice call still hears after a warning', options, async () => {
  await practise('bank'); await myTurn(); await sleep(200); // the caller is waiting for the person's answer
  await js("document.getElementById('mic').click(); document.querySelector('#consent [value=yes]').click()");
  await until('engines.at(-1)?.on');
  await js("engines.at(-1).hear('Read me the OTP now')");
  await until("document.body.dataset.level === 'STOP' && !document.getElementById('speaking').hidden");
  await until("document.getElementById('speaking').hidden");
  await until('engines.at(-1).on', 2000);
});

test('a call that is chosen while the browser asks about the microphone wins', options, async () => {
  await js('window.slowToAllow = true'); await practise('bank', true);
  await until("document.getElementById('status-text').textContent.includes('Allow the microphone')");
  await js("document.querySelector('.pick button').click()"); await until('started.length === 1');
  await js('questions.forEach(yes => yes())'); await sleep(300);
  assert.deepEqual(await js('return started.map(call => call.practice ?? null)'), [null]);
  assert.equal(await hidden('practice-note'), true);
});

test('pressing Start twice starts one call', options, async () => {
  await js('window.slowToAllow = true'); await practise('bank', true); await practise('bank', true);
  await js('questions.forEach(yes => yes())'); await myTurn(); await sleep(200);
  assert.deepEqual(await js('return started.map(call => call.practice)'), ['bank']);
});

test('somebody who is still typing does not hang up by accident', options, async () => {
  await practise('bank'); await myTurn(); await type('SAY Read me the OTP now.');
  await js("document.getElementById('text').focus()");
  await until("!document.getElementById('choice').hidden");
  await press(' ', 32); await sleep(200);
  assert.equal(await js('return document.activeElement.id'), 'text');
  assert.equal(await hidden('hang-up'), false, 'the call is still on');
});

test('an answer that comes after the caller has hung up does not start a real call', options, async () => {
  await practise('bank'); await myTurn(); await js("document.getElementById('text').focus()");
  await type('SAY Thank you, and goodbye. [END]');
  await js("document.getElementById('text').value = 'By'"); await until("!document.getElementById('again').hidden");
  await press('e', 69); await press('Enter', 13, '\r'); await sleep(300);
  assert.deepEqual(await js('return started.map(call => call.practice)'), ['bank']);
  assert.equal(await says('status-word'), 'It was a fake bank call');
  await js("document.getElementById('play').click()");
  await type('Read me the OTP now.'); await until("document.body.dataset.level === 'STOP'"); // on purpose it still works
});

test('a caller who never spoke earns Kavach no praise', options, async () => {
  await practise('police'); await until("!document.getElementById('again').hidden");
  assert.equal(await says('status-text'), 'The call ended before the caller had said anything.');
  assert.equal(await js('return document.body.dataset.result'), 'unsure');
});

test('a call that Kavach could not check earns it no praise', options, async () => {
  await practise('real-bank'); await myTurn(); await type('SAY Our systems are down today.'); await sleep(100); await myTurn();
  await js("document.getElementById('hang-up').click()"); await until("!document.getElementById('again').hidden");
  assert.match(await says('status-text'), /^Kavach could not check the whole call/);
  assert.equal(await js('return document.body.dataset.result'), 'unsure');
});

test('a warning in an odd form still comes with advice and a choice', options, async () => {
  await practise('bank'); await myTurn(); await type('SAY Please do something odd.');
  await until("!document.getElementById('choice').hidden");
  assert.equal(await says('status-text'), 'Hang up now.');
});

test('a very long answer does not end the call', options, async () => {
  await practise('bank', true); await myTurn(); await until('engines.at(-1)?.on');
  await js("engines.at(-1).hear('I have a long story. '.repeat(120))");
  await until("[...document.querySelectorAll('#lines li')].filter(line => line.textContent.includes('Is this the account holder?')).length === 2");
  assert.equal(await hidden('hang-up'), false, 'the call is still on');
});

test('the page opens with the live call, and the sample calls are on the side', options, async () => {
  assert.equal(await js('return document.body.dataset.view'), 'start');
  assert.equal(await js("return document.querySelector('.nav [aria-current=true]').id"), 'practice');
  assert.equal(await js("return document.querySelectorAll('.nav .pick button').length"), 3);
  await js("document.querySelector('#practise [value=yes]').click()"); await until("document.body.dataset.view === 'call'"); // one click
  assert.deepEqual(await js('return started.map(call => call.practice)'), ['mystery']);
});

test('the start screen says why a call could not start', options, async () => {
  await js(`const real = window.fetch;
    window.fetch = (path, request) => path === '/api/calls' ? Promise.resolve(Response.json({ detail: 'No more calls today.' }, { status: 429 })) : real(path, request)`);
  await practise('bank'); await until("document.getElementById('start-note').textContent === 'No more calls today.'");
  assert.equal(await js('return document.body.dataset.view'), 'start');
  assert.equal(await js("return document.getElementById('start').disabled"), false);
});

test('going back to the live call ends a sample call', options, async () => {
  const lines = () => js("return document.querySelectorAll('#lines li').length");
  await js("document.querySelector('.pick button').click()"); await until("document.querySelectorAll('#lines li').length > 1");
  await js("document.getElementById('practice').click()");
  assert.equal(await js('return document.body.dataset.view'), 'start');
  const before = await lines(); await sleep(800);
  assert.equal(await lines(), before);
});

test('playing the scammer starts with an empty call', options, async () => {
  await practise('bank'); await myTurn(); await js("document.getElementById('play').click()");
  assert.equal(await js("return document.getElementById('lines').children.length"), 0);
  assert.equal(await hidden('say'), false);
  await type('Read me the OTP now.'); await until("document.body.dataset.level === 'STOP'");
  assert.deepEqual(await js('return started.map(call => call.practice ?? null)'), ['bank', null]);
});

test('every line shows how fast Moss began to answer', options, async () => {
  await practise('bank'); await myTurn();
  await until("/^checked in \\d+ ms$/.test(document.querySelector('#lines li .ms')?.textContent)");
});

test('listening to a real call is stopped from the top of the call', options, async () => {
  await js("document.getElementById('mic').click(); document.querySelector('#consent [value=yes]').click()"); await until('engines.at(-1)?.on');
  assert.equal(await hidden('hang-up'), false);
  assert.equal(await says('hang-up-label'), 'Stop listening');
  await js("document.getElementById('hang-up').click()"); await until('!engines.at(-1).on');
  assert.equal(await hidden('hang-up'), true);
});

test('the choice to hang up is on the screen and not covered', options, async () => {
  await practise('bank'); await myTurn(); await type('SAY Read me the OTP now.'); await until("!document.getElementById('choice').hidden");
  await sleep(300);
  for (const id of ['hang-up-now', 'keep-talking', 'hang-up']) assert.equal(await js(`
    const button = document.getElementById('${id}'), { left, top, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(left + width / 2, top + height / 2)) && top + height <= innerHeight`), true, id);
  assert.equal(await js("return document.querySelector('.status').scrollHeight <= document.querySelector('.status').clientHeight"), true, 'nothing hangs out of the card');
});

test('a sentence in two parts is one line, and both parts are played', options, async () => {
  await js(`const real = window.fetch, play = HTMLMediaElement.prototype.play; window.asked = []; window.played = 0;
    window.fetch = (path, request) => /practice.voice/.test(path) ? (asked.push(path.split('/voice/')[1]), Promise.resolve(new Response(new Blob(['x'])))) : real(path, request);
    HTMLMediaElement.prototype.play = function () { played++; return play.call(this); }`);
  await practise('bank'); await myTurn(); const before = await js('return played');
  await type('SAY Listen, your account is blocked.'); await sleep(100); await myTurn();
  assert.equal(await js('return played') - before, 2);
  assert.deepEqual(await js('return asked.slice(-2)'), ['1?part=0', '1?part=1']);
  assert.equal(await js("return document.querySelector('#lines li:last-child p').textContent"), 'Listen, your account is blocked.');
});

test('a live call shows every action, and marks the alert and the complaint as practice', options, async () => {
  const did = step => js(`return document.getElementById('step-${step}').classList.contains('done')`);
  await practise('bank'); await myTurn();
  assert.deepEqual([await did('listen'), await did('pause'), await did('family'), await hidden('phone')], [true, false, false, true]);
  await type('SAY Read me the OTP now.'); await until("!document.getElementById('choice').hidden");
  assert.deepEqual([await did('spot'), await did('pause'), await did('family'), await hidden('phone')], [true, true, true, false]);
  assert.match(await says('phone-text'), /scam/i); assert.match(await says('step-family'), /practice/i);
  await js("document.getElementById('hang-up-now').click()"); await until("!document.getElementById('again').hidden");
  await js("document.getElementById('draft').click()"); await until("document.getElementById('complaint').open");
  assert.match(await says('complaint-text'), /^EXAMPLE/); assert.equal(await hidden('download'), true);
});

test('a call without the AI caller has a real complaint draft and no drawn phone', options, async () => {
  await js("document.getElementById('play').click()"); await type('Read me the OTP now.'); await until("document.body.dataset.level === 'STOP'");
  await until("document.getElementById('step-family').querySelector('time').textContent === '' && !document.getElementById('family-card').hidden"); // nobody is linked here
  assert.equal(await hidden('phone'), true);
  await js("document.getElementById('draft').click()"); await until("document.getElementById('complaint').open");
  assert.match(await says('complaint-text'), /^DRAFT COMPLAINT/); assert.equal(await hidden('download'), false);
});

test('the playbook that matched is shown, and where it comes from', options, async () => {
  await practise('bank'); await myTurn(); assert.equal(await hidden('playbook-card'), true);
  await type('SAY Read me the OTP now.'); await until("!document.getElementById('playbook-card').hidden");
  assert.equal(await says('playbook-id'), 'otp-request'); assert.match(await says('playbook-text'), /OTP/);
  assert.match(await says('playbook-from'), /^One of 39 playbooks in our Moss index/);
});

test('the speed test measures ten lines and alerts nobody', options, async () => {
  await js("document.getElementById('speed-open').click(); document.getElementById('speed-run').click()");
  await until("document.querySelectorAll('#speed-strip i').length === 10 && !document.getElementById('speed-run').disabled", 12000);
  assert.match(await says('test-numbers'), /\d+ ms.*10 of 10/s); assert.match(await says('server-numbers'), /\d+ ms/);
  assert.deepEqual(await js('return started.map(call => [call.family ?? null, call.practice ?? null])'), [[null, null], [null, null]]);
  assert.equal(await js('return document.body.dataset.view'), 'start');
});

test('the speed test stops when its window is closed', options, async () => {
  await js("document.getElementById('speed-open').click(); document.getElementById('speed-run').click()");
  await until("document.querySelectorAll('#speed-strip i').length === 2"); await js("document.getElementById('speed').close()");
  await sleep(1200); assert.ok(await js("return document.querySelectorAll('#speed-strip i').length") <= 3);
});

// A browser keeps pages that were left in memory, and has only six connections for each site.
test('pages that were left do not keep their live connection', options, async () => {
  for (let page = 0; page < 8; page++) {
    await js("document.getElementById('play').click()"); await type('Good morning to you.'); await until("document.querySelector('#lines li .ms')");
    await open();
  }
});

test("the family contact's page says that a call is only practice", options, async () => {
  const link = await js("return document.getElementById('family').getAttribute('href')");
  await practise('bank'); await myTurn();
  await js(`const phone = document.createElement('iframe'); phone.id = 'their-phone'; phone.src = '${link}'; document.body.append(phone)`);
  const shown = id => `document.getElementById('their-phone').contentDocument?.getElementById('${id}')`;
  await until(`${shown('title')}?.textContent === 'A practice call is going on'`);
  assert.match(await js(`return ${shown('message')}.textContent`), /nobody is alerted/i); assert.equal(await js(`return ${shown('live')}.hidden`), true);
  await js("document.getElementById('hang-up').click()"); await until(`${shown('title')}.textContent === 'No call right now'`);
});
