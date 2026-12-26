import { canListen, listen } from './listen.js';
import { converse, resultOf } from './practice.js';
import { browserSays, clip, hush, languageOf, play, soundFrom } from './speech.js';

const $ = id => document.getElementById(id);
const STATUS = {
  READY: ['Ready', 'Kavach checks every line the moment it is said.'],
  SAFE: ['Listening', 'Nothing wrong so far.'],
  WATCH: ['Be careful', 'Something about this call is odd.'],
  STOP: ['Hang up now', 'Do not pay, share a code or install anything.'],
};
const LABEL = { identity: 'Claimed to be', phone: 'Phone', upi_id: 'UPI ID', bank_account: 'Account', amount: 'Amount', link_or_app: 'Link or app' };
const WHO = { caller: 'Caller', person: 'Person on the call', unknown: 'On the call' };
const CALLERS = {
  mystery: 'Scam or genuine? You find out at the end.', police: 'Says that you are under digital arrest.',
  bank: 'Says that your KYC has expired.', 'real-bank': 'A genuine call. Kavach should stay quiet.',
};
// Two calls without a script: who is on the line, what is going on, the entry on the side, and what stands there before the first line.
const SCAMMER = { from: 'You play the scammer', to: 'Type what the caller says', entry: $('play'), typing: 'play', empty: 'Say what a scammer would say, and try to get past Kavach.' };
const REAL = { from: 'A real call', to: 'Kavach hears it through this microphone', entry: $('mic'), empty: 'Put the phone on speaker near this device. What is said will appear here.' };
const NOTHING = { level: 'READY', lines: [], evidence: [], advice: [], questions: [], alerts: [] }; // a call that has not begun
// The server's fixed warning signs, in the words a family would use.
const SIGNS = {
  'arrest threat': 'Threatened an arrest', secrecy: 'Told them to keep it secret', 'remote access app': 'Wants an app that shows their screen',
  'code request': 'Asked for an OTP or PIN', 'safe account': 'Wants money moved to a "safe" account',
};
// What the law says about it. These are facts from the official text, never the words of the model.
const LAW = 'https://indiacode.gov.in/act/72592ac7-d084-4545-95d3-0c98dc49fac3/sections';
const RIGHTS = {
  'arrest threat': ['A real arrest is made in person, by an officer with a name badge and a signed memo.', 'BNSS, sections 36 and 43'],
  secrecy: ['When the police arrest somebody, they must tell a relative or friend.', 'BNSS, section 48'],
};
const REST = 400, PICK_UP = 1000; // ms in the speed test, as in a real call: between two lines, and before anybody speaks
const samples = fetch('/api/scenarios').then(r => r.json());
const RECONNECT = 3000; // ms before opening a refused connection again
const TYPING = 200; // ms without a key press before Kavach starts checking a typed line
const SPEAK_AGAIN = 6000; // ms between spoken warnings
const LANGUAGE = 'en-IN'; // the only one that has been tested
const TARGET = 100; // ms to the first token, our own target; the hackathon asks for 200
const SETTLE = 250; // ms without new words before the AI caller starts on a reply
const SILENCE = 15000; // ms before the AI caller asks whether anybody is there
const ENDINGS = { hangup: 'You hung up.', over: 'The caller hung up.', silence: 'Nobody answered, so the caller hung up.', failed: 'The AI caller stopped answering.' };
const MIC_ERRORS = {
  'not-allowed': 'Allow the microphone in your browser to use your own voice.',
  'service-not-allowed': 'This browser does not allow speech recognition. Use Chrome or Edge.',
  'audio-capture': 'No microphone was found.',
  network: 'Speech recognition could not be reached. Use Chrome or Edge with an internet connection.',
  'language-not-supported': 'This browser cannot recognise that language.',
};

let call, source, run = 0, ear = null, opening = null, typing;
let warning = null, lastSpoke = -Infinity, opened = false; // the spoken warning under way, and whether this call had its first one
let listening = true; // whether the microphone should be on when Kavach is not speaking
let practice = null; // a practice call: { talk, steppedIn, warned }
let tokens = [], waits = []; // ms: first token per line, and last spoken word to advice
let speeds = {}; // the same first tokens, by line
let scene = SCAMMER; // the call that opens with the next line that is typed or heard
let began = 0, clock; // when the call started, and what shows its length
let record = null; // the call that a complaint can be drafted from, also after it has ended: { id, example }
let books = { playbooks: 0, in_index: null }; // what Kavach knows about scams, and how much of it was read from the Moss index
let testing = 0; // counts the speed tests, so that one that was closed stops
const lastWords = [], spokenAt = {}; // when the voice behind each live line ended

const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
function icon(name) {
  const make = tag => document.createElementNS('http://www.w3.org/2000/svg', tag), svg = make('svg'), use = make('use');
  svg.setAttribute('class', 'icon'); svg.setAttribute('aria-hidden', 'true'); use.setAttribute('href', '/static/icons.svg#' + name); svg.append(use);
  return svg;
}
const middle = list => [...list].sort((a, b) => a - b)[Math.ceil(list.length / 2) - 1];
const pause = ms => new Promise(r => setTimeout(r, ms));
const api = async (path, body, method = 'POST') => {
  const r = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!r.ok) throw Object.assign(new Error([(await r.json().catch(() => ({}))).detail].flat().find(d => typeof d === 'string') || 'The server did not answer. Try again.'), { status: r.status });
  return r.json();
};

// One lasting family link per browser, so the family contact is linked once and covered for every later call.
const family = (() => {
  const fresh = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  try { return (localStorage.family ||= fresh()); } catch { return fresh(); }
})();

// What the page shows

// The start screen or a call, with its entry on the side marked.
function show(view, entry) {
  document.body.dataset.view = view; calling(false); $('start-note').textContent = '';
  for (const item of document.querySelectorAll('.nav nav .item')) item.setAttribute('aria-current', item === entry);
}
function calling(on) { $('start').disabled = on; $('start-label').textContent = on ? 'Calling…' : 'Start live call'; }
// Who is speaking now: 'ring' (nobody yet), 'caller', 'person', 'kavach' or nobody.
function whose(turn) { if (turn) document.body.dataset.turn = turn; else delete document.body.dataset.turn; }
function hangUp(label, plain = false) { $('hang-up').hidden = !label; $('hang-up-label').textContent = label; $('hang-up').classList.toggle('plain', plain); }
const callTime = () => { const s = Math.floor((performance.now() - began) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function startClock() { began = performance.now(); clearInterval(clock); $('clock').textContent = callTime(); clock = setInterval(() => { $('clock').textContent = callTime(); }, 250); }
function done(step, yes = true) {
  const item = $('step-' + step); if (item.classList.contains('done') === yes) return;
  item.classList.toggle('done', yes); item.lastChild.textContent = yes ? callTime() : '';
}
function setLevel(level) {
  document.body.dataset.level = level;
  [$('status-word').textContent, $('status-text').textContent] = STATUS[level];
  $('official').hidden = $('kind').hidden = $('playbook-card').hidden = true;
  done('listen', level !== 'READY'); done('spot', level === 'STOP');
  if (level === 'STOP') { $('ask-card').hidden = true; $('side').scrollTop = 0; }
  showEvidence();
}
// A complaint can be drafted from what was saved, or once a call is a scam.
function showEvidence() { $('evidence-card').hidden = !$('evidence').children.length && document.body.dataset.level !== 'STOP'; }
// Says plainly when Moss is not checking the call. The fixed rules still run, but they catch far less.
function setOffline(why) {
  const was = document.body.hasAttribute('data-offline'), { level } = document.body.dataset;
  document.body.toggleAttribute('data-offline', Boolean(why));
  if (level === 'STOP' || level === 'READY') return;
  if (why) { $('status-word').textContent = 'Not protected right now'; $('status-text').textContent = why + ' Do not pay, share a code or install anything on this call.'; }
  else if (was) setLevel(level);
}
// Names the scam and answers a false authority with the real one.
function nameScam({ id, name, text: playbook, source: from, link }) {
  $('kind').hidden = false; $('kind').textContent = 'Likely ' + name;
  $('playbook-card').hidden = !playbook; $('playbook-id').textContent = id; $('playbook-text').textContent = playbook;
  $('playbook-from').textContent = `One of ${books.playbooks} playbooks` + (books.in_index ? ` in our Moss index, ${books.index}. A scam that is added there is known here within 10 minutes.` : '.');
  $('official').hidden = !from; if (!from) return;
  const text = link ? el('a', '', from) : el('span', '', from);
  if (link) { text.href = link; text.target = '_blank'; text.rel = 'noopener noreferrer'; }
  $('official').replaceChildren('Official advice: ', text);
}
function advise(text) { if (text) $('status-text').textContent = text; }
function addWhy(flags) {
  for (const flag of flags) {
    if ([...$('why').children].some(li => li.dataset.flag === flag)) continue;
    const li = el('li', '', SIGNS[flag] || flag); li.dataset.flag = flag;
    if (RIGHTS[flag]) {
      const [fact, section] = RIGHTS[flag], from = el('a', '', section), note = el('small', '', fact + ' ');
      from.href = LAW; from.target = '_blank'; from.rel = 'noopener noreferrer'; note.append(from); li.append(note);
    }
    $('why').append(li); $('why-card').hidden = false;
  }
}
// The words of a line, with the ones that gave the scam away marked.
function marked(text, marks = []) {
  const p = el('p'); let rest = text;
  for (const mark of [...marks].sort((a, b) => text.indexOf(a) - text.indexOf(b))) {
    const at = rest.indexOf(mark); if (at < 0) continue;
    p.append(rest.slice(0, at), el('mark', '', mark)); rest = rest.slice(at + mark.length);
  }
  p.append(rest); return p;
}
function bubble(speaker, body, ms) {
  const li = el('li', speaker); li.append(el('span', 'who', practice && speaker === 'person' ? 'You' : WHO[speaker]), body);
  if (ms != null) timed(li, ms);
  return li;
}
function timed(li, ms) { li.firstChild.append(el('span', 'ms', `checked in ${ms} ms`)); } // how fast Moss began to answer this line
const bottom = () => { $('talk').scrollTop = $('talk').scrollHeight; };
function addLine(l) {
  $('lines').querySelector('.speaking-now')?.remove();
  // The signs come from fixed rules on the server, so they show at once, before Moss has answered.
  $('lines').append(bubble(l.speaker, marked(l.text, l.marks), speeds[l.n])); addWhy(l.flags); bottom();
}
// The words that are being said right now. The server's record of the line takes their place as soon as it arrives.
function nowSaying(speaker, text) {
  let li = $('lines').querySelector('.speaking-now');
  if (!li?.classList.contains(speaker)) { li?.remove(); li = bubble(speaker, el('p')); li.classList.add('speaking-now'); $('lines').append(li); }
  li.querySelector('p').textContent = text; bottom();
}
function addEvidence(e) {
  const row = el('div'); row.append(el('dt', '', LABEL[e.kind] || e.kind), el('dd', '', e.value));
  $('evidence').append(row); showEvidence(); done('evidence');
}
function addToken(n, ms) {
  tokens.push(ms); speeds[n] = ms;
  const li = $('lines').children[n]; if (li && !li.querySelector('.ms')) timed(li, ms);
  addBar($('strip'), n, tokens); $('median').textContent = middle(tokens) + ' ms';
}
function addBar(strip, n, all) {
  const bar = el('i'), ms = all.at(-1); bar.tabIndex = 0; bar.dataset.tip = `Line ${n + 1}: ${ms} ms`;
  bar.style.setProperty('--h', Math.min(56, ms / TARGET * 36) + 'px'); strip.append(bar);
  strip.setAttribute('aria-label', 'First token time for each line, in milliseconds: ' + all.join(', '));
}
function addWait(n) {
  if (!spokenAt[n]) return;
  waits.push(Math.round(performance.now() - spokenAt[n])); delete spokenAt[n];
  $('waited').hidden = false; $('waited-ms').textContent = middle(waits) + ' ms';
}
function showLinked({ pages, phones }) {
  const parts = [phones && `${phones} phone${phones > 1 ? 's' : ''} with alerts on`, pages && `${pages} family page${pages > 1 ? 's' : ''} open`].filter(Boolean);
  $('linked').textContent = parts.length ? 'Linked: ' + parts.join(', ') + '.' : 'No family phone is linked yet.';
  $('linked-short').textContent = phones ? `${phones} linked` : pages ? 'Page open' : 'Not linked';
}
function showAlert(text, note) { $('guardian').replaceChildren(el('p', 'sent', text), el('p', 'quiet', note)); $('family-card').hidden = false; }
// What the family contact's phone would show. It is only drawn, because a made-up scam must not frighten a real family.
function drawPhone(text) {
  $('phone-time').textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); $('phone-text').textContent = text;
  $('guardian').replaceChildren(el('p', 'quiet', 'Practice: nobody was alerted, because the caller is an AI. In a real call, your family contact would see this on their phone.'));
  $('phone').hidden = $('family-card').hidden = false; done('family');
}
function showQuestion(text) { done('ask'); $('question').textContent = text; $('ask-card').hidden = document.body.dataset.level === 'STOP'; } // by then the advice is to hang up

const on = {
  line(m) { addLine(m); if (m.speaker === 'unknown') spokenAt[m.n] = lastWords.shift(); },
  level(m) { setLevel(m.level); if (m.level === 'STOP') cutIn(); },
  advice_delta(m) { addWait(m.n); if (m.level === document.body.dataset.level) advise(m.text); },
  verdict(m) {
    setOffline(m.offline);
    if (m.ttft_ms != null) addToken(m.n, m.ttft_ms);
    delete spokenAt[m.n];
    if (!m.text || m.level !== document.body.dataset.level) return;
    advise(m.text);
    if (m.level !== 'STOP') return;
    if (m.scam) nameScam(m.scam);
    if (practice?.warned) return; // the person chose to go on: the advice is on the screen, and Kavach does not talk over the call again
    if (practice) practice.warned = true;
    warnAloud(m);
  },
  evidence: addEvidence,
  question: m => showQuestion(m.text),
  guardian(m) {
    if (practice) return drawPhone(m.text);
    showAlert(m.text, 'Sending the alert…'); done('family');
  },
  delivery(m) {
    const parts = [m.phones && `sent to ${m.phones} phone${m.phones > 1 ? 's' : ''}`, m.pages && `shown on ${m.pages} open family page${m.pages > 1 ? 's' : ''}`].filter(Boolean);
    const nobody = m.linked ? 'The alert did not get through to the linked phone.' : 'No family phone is linked.';
    done('family', parts.length > 0);
    $('guardian').lastChild.textContent = parts.length ? 'Alert ' + parts.join(' and ') + '.' : `Nobody was reached. ${nobody} Call someone you trust yourself.`;
    $('hold-family').textContent = parts.length ? 'Your family contact has been told. Speak to them first.' : nobody + ' Call someone you trust first.';
  },
  paused: m => { $('hold-reason').textContent = m.reason; $('hold').hidden = false; done('pause'); },
  released: m => { $('hold').hidden = true; $('guardian').append(el('p', 'quiet', m.by === 'guardian' ? 'Your family contact has spoken to you.' : 'You chose to continue.')); },
};

// Draws the whole call from the server's record. Also runs after a lost connection, so that no warning is missed.
function draw(m) {
  const missedStop = m.level === 'STOP' && document.body.dataset.level !== 'STOP';
  for (const id of ['lines', 'evidence', 'why']) $(id).replaceChildren();
  for (const id of ['why-card', 'ask-card']) $(id).hidden = true;
  setLevel(m.level);
  m.lines.forEach(addLine); m.evidence.forEach(addEvidence);
  const last = m.advice.filter(a => a.level === m.level).at(-1);
  advise(last?.text);
  if (m.scam) nameScam(m.scam);
  if (m.questions.length) showQuestion(m.questions.at(-1));
  if (m.alerts.length && practice) on.guardian(m.alerts.at(-1));
  else if (m.alerts.length) { showAlert(m.alerts.at(-1).text, 'Sent to your family contact, if one is linked.'); done('family'); }
  $('hold').hidden = !m.paused; if (m.paused) done('pause');
  setOffline(m.offline);
  if (missedStop) cutIn();
  if (missedStop && last) warnAloud({ ...last, scam: m.scam });
}

class Replaced extends Error {} // another call was started before this one had begun

// An empty page for the next call: from (who is on the line), to (what is going on), entry (on the side), typing (see typingBox), empty.
function prepare({ from, to, entry, typing: mode = '', empty = '' }) {
  delete document.body.dataset.result; tokens = []; waits = []; speeds = {};
  $('number').textContent = from; $('to').textContent = to; $('empty').textContent = empty;
  $('median').textContent = '–'; $('hold-family').textContent = ''; $('strip').replaceChildren(); $('guardian').replaceChildren();
  for (const id of ['again', 'waited', 'replied', 'family-card', 'phone', 'choice']) $(id).hidden = true;
  for (const step of ['listen', 'ask', 'evidence', 'spot', 'warn', 'pause', 'family']) done(step, false);
  clearInterval(clock); $('clock').textContent = '0:00';
  typingBox(mode); whose(); show('call', entry);
}

// who: the AI caller to talk to, if any.
async function newCall(next, who = undefined) {
  practice?.talk.stop('replaced');
  const mine = ++run; source?.close(); hush(); lastSpoke = -Infinity; opened = false; listening = true; lastWords.length = 0;
  const started = await api('/api/calls', { family, practice: who });
  if (mine !== run) throw new Replaced();
  call = started; scene = next === REAL ? REAL : SCAMMER;
  prepare(next); startClock(); record = { id: call.id, example: Boolean(who) };
  $('alerted').textContent = who ? 'Practice alert' : 'Family alerted'; $('draft-label').textContent = who ? 'See an example complaint' : 'Complaint draft for 1930';
  draw(call);
  await connect();
}
// Back to the start screen. Whatever is going on ends here.
function home() {
  practice?.talk.stop('replaced'); run++; hush(); ear?.stop(); source?.close(); call = null; clearInterval(clock); whose();
  show('start', $('practice'));
}
// The call has ended, and the way back to a live call is in the middle of the page.
function callOver() { clearInterval(clock); whose(); showMoss(); $('again').hidden = false; }

// Follows the call. The browser retries a dropped connection by itself, but gives up when the server answers with an error.
function connect() {
  const mine = call.id;
  source?.close();
  source = new EventSource(`/api/calls/${mine}/events`);
  return new Promise((ready, fail) => {
    source.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type === 'snapshot') { $('lost').hidden = true; draw(m); ready(); } else on[m.type]?.(m);
    };
    source.onerror = () => {
      $('lost').hidden = false;
      if (source.readyState !== EventSource.CLOSED) return;
      setTimeout(async () => {
        if (call?.id !== mine) return;
        try { await api('/api/calls/' + mine, undefined, 'GET'); }
        catch (e) { if (e.status === 404) return callEnded(); }
        if (call?.id === mine) connect().catch(() => {});
      }, RECONNECT);
    };
    setTimeout(() => fail(call?.id === mine ? new Error('No live connection to the server. Reload the page.') : new Replaced()), 8000);
  });
}
// A page that was left may stay in the browser's memory, and must not keep one of its few connections. It connects again when it comes back.
addEventListener('pagehide', () => source?.close());
addEventListener('pageshow', e => { if (e.persisted && call) connect().catch(() => {}); });
function callEnded() {
  call = null; $('lost').hidden = true;
  if (!ear) report(new Error('This call has ended. Start a new one.'));
}

// Kavach's spoken warning. The first one on a call opens with a ready-made clip that starts at once,
// while Kokoro prepares the advice for this very call.
function warnAloud(m) {
  if (warning || !$('sound').checked || performance.now() - lastSpoke < SPEAK_AGAIN) return;
  const mine = run, id = call.id;
  const speak = async () => {
    const sound = soundFrom(`/api/calls/${id}/advice/${m.n}/voice`);
    ear?.mute(); // or the microphone would hear Kavach and treat it as the call
    $('speaking').hidden = false; done('warn');
    if (!opened) { opened = true; await play(clip(languageOf(m.text) === 'hi-IN' ? 'stop-hi' : m.scam ? 'stop-' + m.scam.id : 'stop')); }
    const url = await sound;
    if (mine === run) { if (url) await play(url); else await browserSays(m.text); }
    if (url) URL.revokeObjectURL(url);
  };
  warning = speak().finally(() => {
    warning = null; lastSpoke = performance.now(); $('speaking').hidden = true;
    setTimeout(() => { if (listening) ear?.unmute(); }, 300);
  });
}

const send = (speaker, text) => api(`/api/calls/${call.id}/lines`, { speaker, text });
// Live listening must go on when the server has restarted and forgotten the call.
async function sendLive(text) {
  try { if (!call) await openCall(); await send('unknown', text); }
  catch (e) { if (e.status !== 404 || !ear) throw e; call = null; await openCall(); await send('unknown', text); }
}
const startEarly = (speaker, text) => call && api(`/api/calls/${call.id}/draft`, { speaker, text }).catch(() => {}); // only a head start
const openCall = () => call ? Promise.resolve() : (opening ||= newCall(scene).finally(() => { opening = null; }));
const note = text => { $('status-text').textContent = $('start-note').textContent = text; };
const report = e => { if (!(e instanceof Replaced)) { note(e.message); calling(false); } };

// Shows a line word by word while it is said.
// say(onProgress): makes the sound. Resolves to false if there is none, and then the words come at the speed of speech.
async function perform(speaker, text, say, going) {
  const words = text.split(' '); whose(speaker);
  const heard = share => { if (going()) nowSaying(speaker, words.slice(0, Math.max(1, Math.ceil(share * words.length))).join(' ')); };
  heard(0);
  if (!$('sound').checked || !await say(heard)) {
    const length = 700 + text.length * 30, start = performance.now();
    while (going() && performance.now() - start < length) { heard((performance.now() - start) / length); await pause(60); }
  }
  if (going()) whose();
}
async function playSample(sample, button) {
  try {
    run++; hush(); ear?.stop(); await warning; // whatever is still being said stops now
    await newCall({ from: sample.id === 'real-bank' ? 'Your bank' : 'Unknown number', to: 'Calling ' + sample.who, entry: button });
    const mine = run;
    for (let n = 0; n < sample.lines.length; n++) {
      await perform(...sample.lines[n], heard => play(clip(`${sample.id}-${n}`), heard), () => mine === run);
      if (mine !== run) return;
      const { level } = await send(...sample.lines[n]);
      if (warning) await warning; else await pause(level === 'STOP' ? 1800 : 350);
      if (mine !== run) return;
    }
    if (document.body.dataset.level === 'SAFE' && !document.body.hasAttribute('data-offline')) {
      $('status-word').textContent = 'This call was fine'; $('status-text').textContent = 'Nobody asked for money, a code or secrecy, so Kavach stayed quiet.';
    }
    $('to').textContent = 'The sample call is over'; callOver();
  } catch (e) { report(e); }
}

// A practice call: an AI caller talks to the person, and Kavach watches as on any other call. static/practice.js takes the turns.

// Asked before the call starts, so that the browser's question does not come up while the caller is talking.
async function microphoneAllowed() {
  try { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach(t => t.stop()); return true; } catch { return false; }
}
// The caller's sentences, one JSON line each, as soon as each one is written.
async function* sentences(path, request) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
  if (!r.ok) throw new Error('The AI caller did not answer.');
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader(); let rest = '';
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      const lines = (rest + part.value).split('\n'); rest = lines.pop();
      yield* lines.map(line => JSON.parse(line));
    }
  } finally { reader.cancel().catch(() => {}); }
}
// The box for typing: 'answer' to the AI caller, 'play' the scammer, or '' for none. There is none after a practice call:
// an answer that comes a moment too late would open a real call, with the family linked to it.
function typingBox(mode) {
  $('say').hidden = !mode; $('speaker').hidden = mode !== 'play'; $('speaker').value = 'caller';
  $('say-label').textContent = mode === 'answer' ? 'Your answer' : 'What is said on the call';
  $('text').placeholder = mode === 'play' ? 'Say something as the caller' : ear ? 'Answer out loud, or type here' : 'Type your answer';
  if (!mode) $('text').value = '';
}
// The scam is clear: the caller is cut off, in the middle of a sentence if need be, and Kavach speaks.
function cutIn() {
  if (!practice || practice.steppedIn) return;
  practice.steppedIn = practice.cut = true; practice.talk.halt(); hush();
  $('to').textContent = 'Kavach has stepped in'; whose('kavach');
}
// Kavach has said to hang up. In a practice, the person may also try what happens if they do not.
function hangUpOrNot() {
  $('choice').hidden = false;
  if (document.activeElement !== $('text')) $('hang-up-now').focus({ preventScroll: true }); // or the next space they type would hang up
  return new Promise(resolve => { $('keep-talking').onclick = () => { $('choice').hidden = true; practice.cut = false; resolve(); }; });
}

// Plays the parts of a sentence without a gap. Without a sound for one, the browser's voice says the rest.
async function sayParts(parts, sounds, heard, going) {
  const all = parts.join(' ').length; let before = 0;
  for (const [n, part] of parts.entries()) {
    const url = await sounds[n]; if (!going()) return true;
    if (!url) { heard(1); return browserSays(parts.slice(n).join(' '), 1); }
    await play(url, share => heard((before + share * part.length) / all)); URL.revokeObjectURL(url);
    before += part.length + 1;
  }
  return true;
}

async function startPractice(who, byVoice) {
  const start = ++run; hush(); ear?.stop(); calling(true); await warning;
  const asking = setTimeout(note, 400, 'Allow the microphone in your browser, so that the caller can hear you.');
  const withVoice = byVoice && await microphoneAllowed(); clearTimeout(asking);
  if (start !== run) return; // they have chosen something else in the meantime
  try { await newCall({ from: 'Unknown number', to: 'The phone is ringing…', entry: $('practice') }, who); } catch (e) { return report(e); }
  const { id } = call, path = `/api/calls/${id}/practice`, mine = run, replies = [];
  const going = () => mine === run && !practice.cut;
  let soFar = '', asked = false, answered = null; // the answer so far, whether hanging up was offered, and when the person stopped speaking
  whose('ring'); hangUp('Hang up'); $('practice-note').hidden = false; $('hold-release').hidden = true;
  $('hold-family').textContent = 'In a real call, speak to your family contact first.';
  if (withVoice) {
    ear = listen({
      lang: LANGUAGE, settle: SETTLE,
      onWords(text) { practice?.talk.talking(); nowSaying('person', `${soFar} ${text}`.trim()); },
      onDraft() {},
      onLine(text, lastVoice) { answered = lastVoice ?? performance.now(); soFar = `${soFar} ${text}`.trim(); practice?.talk.answer(text); },
      onLevel(level) { $('cue').style.setProperty('--level', document.body.dataset.turn === 'person' ? Math.min(1, level * 8).toFixed(2) : 0); },
      onStop(reason) {
        ear = null; document.body.removeAttribute('data-voice');
        if (reason && practice) { $('to').textContent = `${MIC_ERRORS[reason] || 'The microphone stopped.'} You can type your answers.`; typingBox('answer'); }
      },
    });
    ear.mute(); document.body.dataset.voice = 'on';
  }
  practice = { steppedIn: false, cut: false, warned: false }; typingBox('answer'); if (!withVoice) $('text').focus();
  practice.talk = converse({
    silence: SILENCE, quiet: () => ear?.quiet() ?? Infinity,
    turn(request) { $('to').textContent = 'The caller is speaking'; return sentences(`${path}/turn`, request); },
    think: answer => api(`${path}/draft`, { answer }).catch(() => {}), // only a head start
    async speak({ n, text, parts }) {
      const sounds = $('sound').checked ? parts.map((_, part) => soundFrom(`${path}/voice/${n}?part=${part}`)) : [];
      await sounds[0];
      if (!going()) return;
      if (answered) {
        replies.push(performance.now() - answered); answered = null;
        $('replied').hidden = false; $('replied-s').textContent = (middle(replies) / 1000).toFixed(1) + ' s';
      }
      await perform('caller', text, heard => sayParts(parts, sounds, heard, going), going);
    },
    hear(on) {
      listening = on;
      if (!on) ear?.mute(); else if (!warning) ear?.unmute();
      if (on && !practice?.cut) { whose('person'); $('to').textContent = ear ? 'Your turn. Answer out loud' : 'Your turn. Type your answer'; }
    },
    async sendLine(speaker, text) {
      if (speaker === 'person') soFar = '';
      try {
        let level;
        for (const piece of text.match(/\S[^]{0,399}(?!\S)/g)) ({ level } = await api(`/api/calls/${id}/lines`, { speaker, text: piece })); // the server takes 400 characters at a time
        if (mine === run) await warning;
        if (mine === run && (level === 'STOP' || practice.steppedIn) && !asked) { asked = true; await hangUpOrNot(); }
      } catch { if (mine === run) practice.talk.stop('failed'); }
    },
    onEnd: reason => practiceEnded(path, reason),
  });
}
async function practiceEnded(path, reason) {
  practice = null; call = null; run++; hush(); ear?.stop(); source?.close(); clearInterval(clock); whose();
  typingBox(''); hangUp(''); $('choice').hidden = $('practice-note').hidden = true; $('hold-release').hidden = false;
  $('lines').querySelector('.speaking-now')?.remove();
  const mine = run;
  try {
    const { mark, title, text } = resultOf(await api(`${path}/end`, {}));
    if (mine !== run || reason === 'replaced') return; // another call has begun
    $('to').textContent = ENDINGS[reason]; document.body.dataset.result = mark;
    $('status-word').textContent = title; $('status-text').textContent = text;
    $('kind').hidden = $('official').hidden = $('hold').hidden = true; callOver();
  } catch (e) { if (mine === run) report(e); }
}

$('text').oninput = () => {
  clearTimeout(typing);
  if (practice) return practice.talk.talking();
  const text = $('text').value.trim(), speaker = $('speaker').value;
  if (text.split(/\s+/).length > 2) typing = setTimeout(() => openCall().then(() => startEarly(speaker, text), report), TYPING);
};
$('say').onsubmit = async e => {
  e.preventDefault(); clearTimeout(typing);
  const text = $('text').value.trim(); if (!text) return;
  $('text').value = '';
  if (practice) { if (listening) nowSaying('person', text); return practice.talk.answer(text, true); }
  try { await openCall(); run++; hush(); $('lines').querySelector('.speaking-now')?.remove(); await send($('speaker').value, text); }
  catch (err) { $('text').value = text; report(err); }
};
$('play').onclick = () => { home(); scene = SCAMMER; prepare(SCAMMER); draw(NOTHING); $('text').focus(); };
$('speaker').onchange = () => { $('text').placeholder = $('speaker').value === 'caller' ? 'Say something as the caller' : 'Answer the caller'; };
$('sound').onchange = () => { if (!$('sound').checked) hush(); };
$('hold-release').onclick = () => api(`/api/calls/${call.id}/release?by=person`).catch(report);
$('draft').onclick = async () => {
  const reply = await fetch(`/api/calls/${record.id}/complaint`), { example } = record;
  if (!reply.ok) return report(new Error('The server has already deleted this call.'));
  $('complaint-text').textContent = await reply.text(); $('download').hidden = example;
  $('complaint-title').textContent = example ? 'An example complaint' : 'Complaint draft for 1930';
  $('complaint-note').textContent = example ? 'This is what Kavach writes for you in a real call. This one is only an example, because the caller is an AI.' : 'Kavach wrote this from the call and has not sent it. Check every detail first.';
  $('complaint').showModal();
};
$('download').onclick = () => {
  const a = el('a'); a.href = URL.createObjectURL(new Blob([$('complaint-text').textContent], { type: 'text/plain' })); a.download = 'complaint-draft.txt'; a.click(); URL.revokeObjectURL(a.href);
};

// Live listening starts only after the person agrees, each time.
$('mic').hidden = !canListen();
$('mic').onclick = () => { if (!ear || practice) $('consent').showModal(); };
$('consent').onclose = async () => {
  if ($('consent').returnValue !== 'yes') return;
  $('consent').returnValue = '';
  try { await newCall(REAL); } catch (e) { return report(e); }
  hangUp('Stop listening', true);
  ear = listen({
    lang: LANGUAGE,
    onDraft: text => startEarly('unknown', text),
    onLine(text, lastVoice) { lastWords.push(lastVoice); sendLive(text).catch(report); },
    onStop(reason) {
      ear = null; hangUp(''); $('to').textContent = 'Kavach has stopped listening'; callOver();
      if (reason) report(new Error(MIC_ERRORS[reason] || 'Listening stopped: ' + reason));
    },
  });
};

$('by-voice').checked = canListen(); $('by-voice').closest('label').hidden = !canListen();
$('practice').onclick = $('again').onclick = () => { home(); $('start').focus(); };
$('hang-up').onclick = () => { if (practice) practice.talk.stop('hangup'); else ear?.stop(); };
$('hang-up-now').onclick = () => practice?.talk.stop('hangup');
const chosen = () => $('practise').querySelector('[name=caller]:checked').value;
$('practise').onsubmit = e => { e.preventDefault(); startPractice(chosen(), $('by-voice').checked); };
($('practise').onchange = () => { $('caller-note').textContent = CALLERS[chosen()]; })();

$('link-phone').onclick = () => $('link').showModal();
$('family').href = '/family/' + family;
if (!['localhost', '127.0.0.1'].includes(location.hostname)) { $('qr').src = `/api/family/${family}/qr.svg`; $('qr').hidden = false; $('scan').hidden = false; }
const checkLinked = () => { if (!document.hidden) api('/api/family/' + family, undefined, 'GET').then(showLinked, () => {}); };
checkLinked(); setInterval(checkLinked, 5000);

// How fast Moss is: what the server has measured since it started, and a test that anybody can run

function showNumbers(id, numbers) {
  $(id).replaceChildren(...Object.entries(numbers).map(([name, value]) => { const box = el('div'); box.append(el('dt', '', name), el('dd', '', value)); return box; }));
}
function showProof(id, value, what) { $(id).hidden = !value; $(id).replaceChildren(el('b', '', value), ' ' + what); }
async function showMoss() {
  let now; try { now = await api('/api/latency', undefined, 'GET'); } catch { return; }
  const { requests, p50_ms, p95_ms, under_100ms, under_200ms } = now, ms = value => value ? value + ' ms' : '';
  $('moss-ms').textContent = ms(p50_ms); showProof('proof-median', ms(p50_ms), 'median first token'); showProof('proof-p95', ms(p95_ms), 'for 95% of lines');
  $('server-title').hidden = $('server-numbers').hidden = !requests; $('server-title').textContent = `Since this server started: ${requests} lines`;
  showNumbers('server-numbers', { Median: ms(p50_ms), '95% are within': ms(p95_ms), 'Under 100 ms': `${under_100ms} of ${requests}`, 'Under 200 ms': `${under_200ms} of ${requests}` });
}
async function speedTest() {
  const mine = ++testing, took = [], run = $('speed-run'), going = () => mine === testing;
  run.disabled = true; $('speed-strip').replaceChildren(); $('test-numbers').replaceChildren();
  try {
    const lines = id => samples.then(all => all.find(sample => sample.id === id).lines);
    for (const part of [(await lines('real-bank')).slice(0, 6), (await lines('digital-arrest')).slice(0, 4)]) {
      const { id } = await api('/api/calls', {}); // no family, so nobody is alerted
      await pause(PICK_UP); if (!going()) return;
      for (const [speaker, text] of part) {
        run.textContent = `Line ${took.length + 1} of 10…`;
        const { ttft_ms } = await api(`/api/calls/${id}/lines`, { speaker, text });
        if (!going()) return;
        if (ttft_ms == null) throw new Error('Moss did not answer, so there is nothing to measure.');
        took.push(ttft_ms); addBar($('speed-strip'), took.length - 1, took);
        const under = limit => `${took.filter(ms => ms < limit).length} of ${took.length}`;
        showNumbers('test-numbers', { Median: middle(took) + ' ms', Slowest: Math.max(...took) + ' ms', 'Under 100 ms': under(100), 'Under 200 ms': under(200) });
        await pause(REST); if (!going()) return;
      }
    }
    showMoss();
  } catch (e) { if (going()) $('speed-note').textContent = e.message; }
  if (going()) { run.disabled = false; run.textContent = 'Run it again'; }
}
$('speed-open').onclick = $('speed-side').onclick = () => {
  const busy = Boolean(practice || ear); showMoss();
  $('speed-run').disabled = busy; $('speed-run').textContent = busy ? 'Finish the call first' : 'Run the speed test';
  $('speed').showModal();
};
$('speed-run').onclick = speedTest;
$('speed').onclose = () => { testing++; };
showMoss();
api('/api/knowledge', undefined, 'GET').then(known => { books = known; showProof('proof-books', known.in_index && String(known.playbooks), 'playbooks in a Moss index'); }, () => {});
setLevel('READY');
window.speechSynthesis?.getVoices(); // some browsers load voices only after the first request

function sampleItem(sample) {
  const item = el('button', 'item'), title = el('span', '', sample.title); item.type = 'button';
  title.append(el('small', '', sample.note)); item.append(icon('play'), title); item.onclick = () => playSample(sample, item);
  return item;
}
samples.then(all => $('pick').replaceChildren(...all.map(sampleItem)));
