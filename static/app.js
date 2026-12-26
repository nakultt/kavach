import { canListen, listen } from './listen.js';
import { converse, resultOf } from './practice.js';
import { browserSays, clip, hush, languageOf, play, soundFrom } from './speech.js';

const $ = id => document.getElementById(id);
const STATUS = {
  READY: ['Ready', 'Pick a call above. Kavach will listen and tell you if something is wrong.'],
  SAFE: ['Listening', 'Nothing wrong so far.'],
  WATCH: ['Be careful', 'Something about this call is odd.'],
  STOP: ['Hang up now', 'Do not pay, share a code or install anything.'],
};
const LABEL = { identity: 'Claimed to be', phone: 'Phone', upi_id: 'UPI ID', bank_account: 'Account', amount: 'Amount', link_or_app: 'Link or app' };
const WHO = { caller: 'Caller', person: 'Person on the call', unknown: 'On the call' };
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
const RECONNECT = 3000; // ms before opening a refused connection again
const TYPING = 200; // ms without a key press before Kavach starts checking a typed line
const SPEAK_AGAIN = 6000; // ms between spoken warnings
const LANGUAGE = 'en-IN'; // the only one that has been tested
const TARGET = 100; // ms to the first token, our own target; the hackathon asks for 200
const SETTLE = 350, ANSWER_PAUSE = 650; // ms without new words before the AI caller starts on a reply, and ms more before it says it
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
const lastWords = [], spokenAt = {}; // when the voice behind each live line ended

const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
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

const done = (step, yes = true) => $('step-' + step).classList.toggle('done', yes);
function setLevel(level) {
  document.body.dataset.level = level;
  [$('status-word').textContent, $('status-text').textContent] = STATUS[level];
  $('official').hidden = $('kind').hidden = true;
  done('listen', level !== 'READY'); done('spot', level === 'STOP');
  if (level === 'STOP') $('ask-card').hidden = true;
}
// Says plainly when Moss is not checking the call. The fixed rules still run, but they catch far less.
function setOffline(why) {
  const was = document.body.hasAttribute('data-offline'), { level } = document.body.dataset;
  document.body.toggleAttribute('data-offline', Boolean(why));
  if (level === 'STOP' || level === 'READY') return;
  if (why) { $('status-word').textContent = 'Not protected right now'; $('status-text').textContent = why + ' Do not pay, share a code or install anything on this call.'; }
  else if (was) setLevel(level);
}
// Names the scam and answers a false authority with the real one.
function nameScam({ name, source: from, link }) {
  $('kind').hidden = false; $('kind').textContent = 'Likely ' + name;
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
function bubble(speaker, body) { const li = el('li', speaker); li.append(el('span', 'who', practice && speaker === 'person' ? 'You' : WHO[speaker]), body); return li; }
const bottom = () => { $('lines').scrollTop = $('lines').scrollHeight; };
function addLine(l) {
  $('lines').querySelector('.speaking-now')?.remove();
  // The signs come from fixed rules on the server, so they show at once, before Moss has answered.
  $('lines').append(bubble(l.speaker, marked(l.text, l.marks))); addWhy(l.flags); bottom();
}
// The words that are being said right now. The server's record of the line takes their place as soon as it arrives.
function nowSaying(speaker, text) {
  let li = $('lines').querySelector('.speaking-now');
  if (!li?.classList.contains(speaker)) { li?.remove(); li = bubble(speaker, el('p')); li.classList.add('speaking-now'); $('lines').append(li); }
  li.querySelector('p').textContent = text; bottom();
}
function addEvidence(e) {
  const row = el('div'); row.append(el('dt', '', LABEL[e.kind] || e.kind), el('dd', '', e.value));
  $('evidence').append(row); $('no-evidence').hidden = true;
}
function addToken(n, ms) {
  tokens.push(ms);
  const bar = el('i'); bar.tabIndex = 0; bar.dataset.tip = `Line ${n + 1}: ${ms} ms`;
  bar.style.setProperty('--h', Math.min(72, ms / TARGET * 48) + 'px'); $('strip').append(bar);
  $('median').textContent = middle(tokens) + ' ms'; $('speed-note').textContent = `First token in ${middle(tokens)} ms`;
  $('strip').setAttribute('aria-label', 'First token time for each line, in milliseconds: ' + tokens.join(', '));
}
function addWait(n) {
  if (!spokenAt[n]) return;
  waits.push(Math.round(performance.now() - spokenAt[n])); delete spokenAt[n];
  $('waited').hidden = false; $('waited-ms').textContent = middle(waits) + ' ms';
}
function showLinked({ pages, phones }) {
  const parts = [phones && `${phones} phone${phones > 1 ? 's' : ''} with alerts on`, pages && `${pages} family page${pages > 1 ? 's' : ''} open`].filter(Boolean);
  $('linked').textContent = parts.length ? 'Linked: ' + parts.join(', ') + '.' : 'No family phone is linked yet.';
}
function showAlert(text, note) { $('guardian').replaceChildren(el('p', 'sent', text), el('p', 'quiet', note)); }
function showQuestion(text) { $('question').textContent = text; $('ask-card').hidden = document.body.dataset.level === 'STOP'; } // by then the advice is to hang up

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
    if (practice) return showAlert(m.text, 'Practice call: nobody is alerted. In a real call, your family contact would get this now.');
    showAlert(m.text, 'Sending the alert…'); done('family');
  },
  delivery(m) {
    const parts = [m.phones && `sent to ${m.phones} phone${m.phones > 1 ? 's' : ''}`, m.pages && `shown on ${m.pages} open family page${m.pages > 1 ? 's' : ''}`].filter(Boolean);
    const nobody = m.linked ? 'The alert did not get through to the linked phone.' : 'No family phone is linked.';
    done('family', parts.length > 0);
    $('guardian').lastChild.textContent = parts.length ? 'Alert ' + parts.join(' and ') + '.' : `Nobody was reached. ${nobody} Call someone you trust yourself.`;
    $('hold-family').textContent = parts.length ? 'Your family contact has been told. Speak to them first.' : nobody + ' Call someone you trust first.';
  },
  paused: m => { $('hold-reason').textContent = m.reason; $('hold').hidden = false; },
  released: m => { $('hold').hidden = true; $('guardian').append(el('p', 'quiet', m.by === 'guardian' ? 'Your family contact has spoken to you.' : 'You chose to continue.')); },
};

// Draws the whole call from the server's record. Also runs after a lost connection, so that no warning is missed.
function draw(m) {
  const missedStop = m.level === 'STOP' && document.body.dataset.level !== 'STOP';
  for (const id of ['lines', 'evidence', 'why']) $(id).replaceChildren();
  for (const id of ['why-card', 'ask-card']) $(id).hidden = true;
  $('no-evidence').hidden = m.evidence.length > 0;
  setLevel(m.level);
  m.lines.forEach(addLine); m.evidence.forEach(addEvidence);
  const last = m.advice.filter(a => a.level === m.level).at(-1);
  advise(last?.text);
  if (m.scam) nameScam(m.scam);
  if (m.questions.length) showQuestion(m.questions.at(-1));
  if (m.alerts.length && practice) on.guardian(m.alerts.at(-1));
  else if (m.alerts.length) { showAlert(m.alerts.at(-1).text, 'Sent to your family contact, if one is linked.'); done('family'); }
  $('hold').hidden = !m.paused;
  setOffline(m.offline);
  if (missedStop) cutIn();
  if (missedStop && last) warnAloud({ ...last, scam: m.scam });
}

class Replaced extends Error {} // another call was started before this one had begun

async function newCall(from = 'Unknown number', to = 'Kavach is listening', who = undefined) {
  practice?.talk.stop('replaced');
  const mine = ++run; source?.close(); hush(); tokens = []; waits = []; lastSpoke = -Infinity; opened = false; listening = true; lastWords.length = 0;
  const started = await api('/api/calls', { family, practice: who });
  if (mine !== run) throw new Replaced();
  call = started; typingBox(true);
  delete document.body.dataset.result; $('again').hidden = true;
  $('steps').scrollIntoView({ block: 'start', behavior: document.hidden ? 'instant' : 'smooth' });
  $('number').textContent = from; $('to').textContent = to; document.body.dataset.call = 'on';
  $('strip').replaceChildren(); $('draft').hidden = Boolean(who); $('waited').hidden = $('replied').hidden = true;
  $('median').textContent = '–'; $('speed-note').textContent = $('hold-family').textContent = '';
  $('guardian').replaceChildren(); done('warn', false); done('family', false);
  draw(call);
  await connect();
}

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
  try { await openCall(); await send('unknown', text); }
  catch (e) { if (e.status !== 404) throw e; call = null; await openCall(); await send('unknown', text); }
}
const startEarly = (speaker, text) => call && api(`/api/calls/${call.id}/draft`, { speaker, text }).catch(() => {}); // only a head start
const openCall = () => call ? Promise.resolve() : (opening ||= newCall().finally(() => { opening = null; }));
const report = e => { if (!(e instanceof Replaced)) $('status-text').textContent = e.message; };

const pressed = button => [...$('pick').children].forEach(b => b.setAttribute('aria-pressed', b === button));

// Shows a line word by word while it is said.
// say(onProgress): makes the sound. Resolves to false if there is none, and then the words come at the speed of speech.
async function perform(speaker, text, say, going) {
  const words = text.split(' ');
  const heard = share => { if (going()) nowSaying(speaker, words.slice(0, Math.max(1, Math.ceil(share * words.length))).join(' ')); };
  heard(0);
  if ($('sound').checked && await say(heard)) return;
  const length = 700 + text.length * 30, start = performance.now();
  while (going() && performance.now() - start < length) { heard((performance.now() - start) / length); await pause(60); }
}
async function playSample(sample, button) {
  try {
    run++; hush(); ear?.stop(); await warning; // whatever is still being said stops now
    await newCall(sample.id === 'real-bank' ? 'Your bank' : 'Unknown number', 'Calling ' + sample.who);
    const mine = run; pressed(button);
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
// The box for typing: normally the visitor plays the scammer, but in a practice call they answer the AI caller.
function answering(on) {
  $('speaker').hidden = on; $('speaker').value = 'caller';
  $('say-label').textContent = on ? 'You can also type your answers.' : 'Or play the scammer yourself. Try to get past Kavach.';
  $('text').placeholder = on ? 'Answer the caller' : 'Say something as the caller';
}
// Off after a practice call: an answer that comes a moment too late would open a real call, with the family linked to it.
function typingBox(on) { $('say').hidden = !on; $('play').hidden = on; if (!on) $('text').value = ''; }
// The scam is clear: the caller is cut off, in the middle of a sentence if need be, and Kavach speaks.
function cutIn() {
  if (!practice || practice.steppedIn) return;
  practice.steppedIn = practice.cut = true; practice.talk.halt(); hush();
  $('to').textContent = 'Kavach has stepped in';
}
// Kavach has said to hang up. In a practice, the person may also try what happens if they do not.
function hangUpOrNot() {
  $('choice').hidden = false;
  if (document.activeElement !== $('text')) $('hang-up-now').focus({ preventScroll: true }); // or the next space they type would hang up
  return new Promise(resolve => { $('keep-talking').onclick = () => { $('choice').hidden = true; practice.cut = false; resolve(); }; });
}

async function startPractice(who, byVoice) {
  const start = ++run; hush(); ear?.stop(); await warning;
  const asking = setTimeout(() => report(new Error('Allow the microphone in your browser, so that the caller can hear you.')), 400);
  const withVoice = byVoice && await microphoneAllowed(); clearTimeout(asking);
  if (start !== run) return; // they have chosen something else in the meantime
  try { await newCall('Unknown number', 'The phone is ringing…', who); } catch (e) { return report(e); }
  const { id } = call, path = `/api/calls/${id}/practice`, mine = run, replies = [];
  const going = () => mine === run && !practice.cut;
  let soFar = '', asked = false, answered = null; // the answer so far, whether hanging up was offered, and when the person stopped speaking
  pressed($('practice')); answering(true); $('hang-up').hidden = $('practice-note').hidden = false; $('hold-release').hidden = true;
  $('hold-family').textContent = 'In a real call, speak to your family contact first.';
  if (withVoice) {
    ear = listen({
      lang: LANGUAGE, settle: SETTLE,
      onWords(text) { practice?.talk.talking(); nowSaying('person', `${soFar} ${text}`.trim()); },
      onDraft() {},
      onLine(text, lastVoice) { answered = lastVoice ?? performance.now(); soFar = `${soFar} ${text}`.trim(); practice?.talk.answer(text); },
      onStop(reason) { ear = null; if (reason && practice) $('to').textContent = `${MIC_ERRORS[reason] || 'The microphone stopped.'} You can type your answers.`; },
    });
    ear.mute();
  }
  practice = { steppedIn: false, cut: false, warned: false };
  practice.talk = converse({
    answerPause: ANSWER_PAUSE, silence: SILENCE,
    turn(request) { $('to').textContent = 'The caller is speaking'; return sentences(`${path}/turn`, request); },
    think: answer => api(`${path}/draft`, { answer }).catch(() => {}), // only a head start
    async speak({ n, text }) {
      const url = $('sound').checked ? await soundFrom(`${path}/voice/${n}`) : null;
      if (!going()) return;
      if (answered) {
        replies.push(performance.now() - answered); answered = null;
        $('replied').hidden = false; $('replied-s').textContent = (middle(replies) / 1000).toFixed(1) + ' s';
      }
      await perform('caller', text, heard => { if (url) return play(url, heard); heard(1); return browserSays(text, 1); }, going);
      if (url) URL.revokeObjectURL(url);
    },
    hear(on) {
      listening = on;
      if (!on) ear?.mute(); else if (!warning) ear?.unmute();
      if (on && !practice?.cut) $('to').textContent = ear ? 'Your turn. Answer out loud' : 'Your turn. Type your answer';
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
  practice = null; call = null; run++; hush(); ear?.stop(); source?.close();
  answering(false); typingBox(false); $('hang-up').hidden = $('choice').hidden = $('practice-note').hidden = true; $('hold-release').hidden = false;
  $('lines').querySelector('.speaking-now')?.remove();
  const mine = run;
  try {
    const { mark, title, text } = resultOf(await api(`${path}/end`, {}));
    if (mine !== run || reason === 'replaced') return; // another call has begun
    $('to').textContent = ENDINGS[reason]; document.body.dataset.result = mark;
    $('status-word').textContent = title; $('status-text').textContent = text;
    $('kind').hidden = $('official').hidden = $('hold').hidden = true; $('again').hidden = false;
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
$('play').onclick = () => { typingBox(true); $('text').focus(); };
$('speaker').onchange = () => { $('text').placeholder = $('speaker').value === 'caller' ? 'Say something as the caller' : 'Answer the caller'; };
$('sound').onchange = () => { if (!$('sound').checked) hush(); };
$('hold-release').onclick = () => api(`/api/calls/${call.id}/release?by=person`).catch(report);
$('draft').onclick = async () => {
  const text = await (await fetch(`/api/calls/${call.id}/complaint`)).text();
  const a = el('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = 'complaint-draft.txt'; a.click(); URL.revokeObjectURL(a.href);
};

// Live listening starts only after the person agrees, each time.
$('mic').hidden = !canListen();
$('mic').onclick = () => { if (ear && !practice) ear.stop(); else $('consent').showModal(); };
$('consent').onclose = async () => {
  if ($('consent').returnValue !== 'yes') return;
  $('consent').returnValue = '';
  try { await newCall('Live call', 'Kavach hears this through your microphone'); } catch (e) { return report(e); }
  pressed(null);
  ear = listen({
    lang: LANGUAGE,
    onDraft: text => startEarly('unknown', text),
    onLine(text, lastVoice) { lastWords.push(lastVoice); sendLive(text).catch(report); },
    onStop(reason) { ear = null; $('mic').textContent = 'Or try it with your own voice'; if (reason) report(new Error(MIC_ERRORS[reason] || 'Listening stopped: ' + reason)); },
  });
  $('mic').textContent = 'Stop listening';
};

$('by-voice').checked = canListen(); $('by-voice').closest('label').hidden = !canListen();
$('again').onclick = () => $('practise').showModal();
$('hang-up').onclick = $('hang-up-now').onclick = () => practice?.talk.stop('hangup');
$('practise').onclose = () => {
  if ($('practise').returnValue !== 'yes') return;
  $('practise').returnValue = '';
  startPractice($('practise').querySelector('[name=caller]:checked').value, $('by-voice').checked);
};

$('family').href = '/family/' + family;
if (!['localhost', '127.0.0.1'].includes(location.hostname)) { $('qr').src = `/api/family/${family}/qr.svg`; $('qr').hidden = false; $('scan').hidden = false; }
const checkLinked = () => { if (!document.hidden) api('/api/family/' + family, undefined, 'GET').then(showLinked, () => {}); };
checkLinked(); setInterval(checkLinked, 5000);
setLevel('READY');
window.speechSynthesis?.getVoices(); // some browsers load voices only after the first request

function card(title, note, onclick) {
  const b = el('button', '', title); b.type = 'button'; b.append(el('small', '', note)); b.setAttribute('aria-pressed', false);
  b.onclick = () => onclick(b);
  return b;
}
fetch('/api/scenarios').then(r => r.json()).then(samples => {
  const practise = card('Practice call', 'An AI calls you. Is it a scam?', () => $('practise').showModal());
  practise.id = 'practice';
  $('pick').replaceChildren(...samples.map(sample => card(sample.title, sample.note, b => playSample(sample, b))), practise);
});
