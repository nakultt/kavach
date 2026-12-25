import { canListen, listen } from './listen.js';

const $ = id => document.getElementById(id);
const STATUS = {
  READY: ['Ready', 'Play a sample call, or let Kavach listen to a real one.'],
  SAFE: ['Listening', 'Nothing suspicious so far.'],
  WATCH: ['Be careful', 'Something about this call is odd.'],
  STOP: ['Stop. This looks like a scam.', 'Do not pay, share a code or install anything.'],
};
const LABEL = { identity: 'Claimed to be', phone: 'Phone', upi_id: 'UPI ID', bank_account: 'Account', amount: 'Amount', link_or_app: 'Link or app' };
const WHO = { caller: 'Caller', person: 'Person on the call', unknown: 'On the call' };
const SPEAK_AGAIN = 6000; // ms between spoken warnings
const RECONNECT = 3000; // ms before opening a refused connection again
const TYPING = 200; // ms without a key press before Kavach starts checking a typed line
const MIC_ERRORS = {
  'not-allowed': 'Allow the microphone in your browser to use live listening.',
  'service-not-allowed': 'This browser does not allow speech recognition. Use Chrome or Edge.',
  'audio-capture': 'No microphone was found.',
  network: 'Speech recognition could not be reached. Use Chrome or Edge with an internet connection.',
  'language-not-supported': 'This browser cannot recognise that language.',
};

let call, source, chosen, run = 0, ear = null, lastSpoke = -Infinity, opening = null, typing;
let tokens = [], waits = []; // ms: first token per line, and last spoken word to advice
const lastWords = [], spokenAt = {}; // when the voice behind each live line ended

const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
const middle = list => [...list].sort((a, b) => a - b)[Math.ceil(list.length / 2) - 1];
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

function setLevel(level) {
  document.body.dataset.level = level;
  [$('status-word').textContent, $('status-text').textContent] = STATUS[level];
  $('official').hidden = true;
}
// Says plainly when Moss is not checking the call. The fixed rules still run, but they catch far less.
function setOffline(why) {
  const was = document.body.hasAttribute('data-offline');
  document.body.toggleAttribute('data-offline', Boolean(why));
  if (document.body.dataset.level === 'STOP' || document.body.dataset.level === 'READY') return;
  if (why) { $('status-word').textContent = 'Not protected right now'; $('status-text').textContent = why + ' Do not pay, share a code or install anything on this call.'; }
  else if (was) setLevel(document.body.dataset.level);
}
// Names the scam and answers a false authority with the real one.
function nameScam({ name, source, link }) {
  $('status-word').textContent = `Stop. Likely ${name}.`;
  $('official').hidden = !source; if (!source) return;
  const from = link ? el('a', '', source) : el('span', '', source);
  if (link) { from.href = link; from.target = '_blank'; from.rel = 'noopener noreferrer'; }
  $('official').replaceChildren('Official advice: ', from);
}
function addLine(l) {
  $('empty').hidden = true;
  const li = el('li', l.speaker); li.append(el('span', 'who', WHO[l.speaker]), el('br'), el('p', '', l.text));
  // These come from fixed rules on the server, so they show at once, before Moss has answered.
  if (l.flags.length) li.append(el('br'), el('span', 'flag', 'Warning sign: ' + l.flags.join(', ')));
  $('lines').append(li); li.scrollIntoView({ block: 'nearest' });
}
function advise(n, level, text) {
  let box = $('advice-' + n);
  if (!box) { box = el('li', 'kavach'); box.id = 'advice-' + n; box.append(el('span'), el('small')); $('lines').append(box); }
  box.className = 'kavach ' + level; box.firstChild.textContent = text; box.scrollIntoView({ block: 'nearest' });
  return box;
}
function addEvidence(e) {
  const row = el('div'); row.append(el('dt', '', LABEL[e.kind] || e.kind), el('dd', '', e.value));
  $('evidence').append(row); $('no-evidence').hidden = true;
}
function addToken(n, ms) {
  tokens.push(ms);
  const bar = el('i'); bar.tabIndex = 0; bar.dataset.tip = `Line ${n + 1}: ${ms} ms`;
  bar.style.setProperty('--h', Math.min(72, ms / 200 * 48) + 'px'); $('strip').append(bar);
  $('median').textContent = middle(tokens) + ' ms';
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

const on = {
  line(m) { addLine(m); if (m.speaker === 'unknown') spokenAt[m.n] = lastWords.shift(); },
  level: m => setLevel(m.level),
  advice_delta(m) { addWait(m.n); advise(m.n, m.level, m.text); },
  verdict(m) {
    setOffline(m.offline);
    if (m.ttft_ms != null) addToken(m.n, m.ttft_ms);
    delete spokenAt[m.n];
    if (!m.text) return;
    advise(m.n, m.level, m.text).lastChild.textContent = m.offline ? m.offline + ' This is the built-in safety rule.'
      : `Kavach, first word after ${m.useful_ms} ms` + (m.early ? '. It had started checking before the line was finished.' : '');
    if (m.level !== 'STOP') return;
    if (m.scam) nameScam(m.scam);
    warnAloud(m.text);
  },
  evidence: addEvidence,
  question: m => $('question').replaceChildren(el('p', 'ask', m.text)),
  guardian: m => $('guardian').replaceChildren(el('p', 'sent', m.text), el('p', 'quiet', 'Sending the alert…')),
  delivery(m) {
    const parts = [m.phones && `sent to ${m.phones} phone${m.phones > 1 ? 's' : ''}`, m.pages && `shown on ${m.pages} open family page${m.pages > 1 ? 's' : ''}`].filter(Boolean);
    const nobody = m.linked ? 'The alert did not get through to the linked phone.' : 'No family phone is linked.';
    $('guardian').lastChild.textContent = parts.length ? 'Alert ' + parts.join(' and ') + '.' : `Nobody was reached. ${nobody} Call someone you trust yourself.`;
    $('hold-family').textContent = parts.length ? 'Your family contact has been told. Speak to them first.' : nobody + ' Call someone you trust first.';
  },
  paused: m => { $('hold-reason').textContent = m.reason; $('hold').hidden = false; },
  released: m => { $('hold').hidden = true; $('guardian').append(el('p', 'quiet', m.by === 'guardian' ? 'Your family contact has spoken to you.' : 'You chose to continue.')); },
};

// Draws the whole call from the server's record. Also runs after a lost connection, so that no warning is missed.
function draw(m) {
  const missedStop = m.level === 'STOP' && document.body.dataset.level !== 'STOP';
  for (const id of ['lines', 'evidence']) $(id).replaceChildren();
  $('empty').hidden = m.lines.length > 0; $('no-evidence').hidden = m.evidence.length > 0;
  setLevel(m.level);
  for (const l of m.lines) { addLine(l); m.advice.filter(a => a.n === l.n).forEach(a => advise(a.n, a.level, a.text)); }
  m.evidence.forEach(addEvidence);
  if (m.scam) nameScam(m.scam);
  if (m.questions.length) on.question({ text: m.questions.at(-1) });
  if (m.alerts.length) $('guardian').replaceChildren(el('p', 'sent', m.alerts.at(-1).text), el('p', 'quiet', 'Sent to your family contact, if one is linked.'));
  $('hold').hidden = !m.paused;
  setOffline(m.offline);
  if (missedStop && m.advice.length) warnAloud(m.advice.at(-1).text);
}

async function newCall() {
  run++; source?.close(); window.speechSynthesis?.cancel(); tokens = []; waits = []; lastSpoke = -Infinity; lastWords.length = 0;
  call = await api('/api/calls', { family });
  $('strip').replaceChildren(); $('draft').hidden = false; $('waited').hidden = true;
  $('median').textContent = '–'; $('hold-family').textContent = '';
  $('guardian').replaceChildren(el('p', 'quiet', 'Not alerted.')); $('question').replaceChildren(el('p', 'quiet', 'No question needed.'));
  draw(call);
  await connect();
}

// Follows the call. The browser retries a dropped connection by itself, but gives up when the server answers with an error.
function connect() {
  const mine = call.id;
  source?.close();
  source = new EventSource(`/api/calls/${mine}/events`);
  return new Promise((done, fail) => {
    source.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type === 'snapshot') { $('lost').hidden = true; draw(m); done(); } else on[m.type]?.(m);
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
    setTimeout(() => fail(new Error('No live connection to the server. Reload the page.')), 8000);
  });
}
function callEnded() {
  call = null; $('lost').hidden = true;
  if (!ear) report(new Error('This call has ended. Start a new one.'));
}

const canSpeak = () => $('sound').checked && window.speechSynthesis?.getVoices().length > 0;
function speak(text, who) {
  return new Promise(done => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = /[\u0900-\u097F]/.test(text) ? 'hi-IN' : 'en-IN';
    const all = speechSynthesis.getVoices(), exact = all.filter(v => v.lang.replace('_', '-') === u.lang);
    const voices = exact.length ? exact : all.filter(v => v.lang.startsWith(u.lang.slice(0, 2)));
    u.voice = voices[{ caller: 0, person: 1, kavach: 2 }[who] % voices.length] || null;
    u.pitch = { caller: .8, person: 1.2, kavach: 1 }[who]; u.rate = 1.08;
    if (who === 'kavach') speechSynthesis.cancel();
    u.onend = u.onerror = done; speechSynthesis.speak(u); setTimeout(done, 15000);
  });
}
async function warnAloud(text) {
  if (!canSpeak() || performance.now() - lastSpoke < SPEAK_AGAIN) return;
  lastSpoke = performance.now();
  ear?.mute(); // or the microphone would hear Kavach and treat it as the call
  await speak(text, 'kavach');
  setTimeout(() => ear?.unmute(), 300);
}

const send = (speaker, text) => api(`/api/calls/${call.id}/lines`, { speaker, text });
// Live listening must go on when the server has restarted and forgotten the call.
async function sendLive(text) {
  try { await openCall(); await send('unknown', text); }
  catch (e) { if (e.status !== 404) throw e; call = null; await openCall(); await send('unknown', text); }
}
const startEarly = (speaker, text) => call && api(`/api/calls/${call.id}/draft`, { speaker, text }).catch(() => {}); // only a head start
const openCall = () => call ? Promise.resolve() : (opening ||= newCall().finally(() => { opening = null; }));
const report = e => { $('status-text').textContent = e.message; };
const pause = ms => new Promise(r => setTimeout(r, ms));

$('play').onclick = async () => {
  try {
    ear?.stop(); await newCall(); const mine = run;
    for (const [speaker, text] of chosen.lines) {
      await (canSpeak() ? speak(text, speaker) : pause(700 + text.length * 22));
      if (mine !== run) return;
      const v = await send(speaker, text);
      if (v.level === 'STOP') await pause(canSpeak() ? 2600 : 900);
    }
  } catch (e) { report(e); }
};
$('text').oninput = () => {
  clearTimeout(typing);
  const text = $('text').value.trim(), speaker = $('speaker').value;
  if (text.split(/\s+/).length > 2) typing = setTimeout(() => openCall().then(() => startEarly(speaker, text), report), TYPING);
};
$('say').onsubmit = async e => {
  e.preventDefault(); clearTimeout(typing);
  const text = $('text').value.trim(); if (!text) return;
  $('text').value = '';
  try { await openCall(); run++; await send($('speaker').value, text); } catch (err) { $('text').value = text; report(err); }
};
$('speaker').onchange = () => { $('text').placeholder = $('speaker').value === 'caller' ? 'Say something as the caller' : 'Answer the caller'; };
$('hold-release').onclick = () => api(`/api/calls/${call.id}/release?by=person`).catch(report);
$('draft').onclick = async () => {
  const text = await (await fetch(`/api/calls/${call.id}/complaint`)).text();
  const a = el('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = 'complaint-draft.txt'; a.click(); URL.revokeObjectURL(a.href);
};

// Live listening starts only after the person agrees, each time.
$('mic').hidden = !canListen();
$('mic').onclick = () => { if (ear) ear.stop(); else $('consent').showModal(); };
$('consent').onclose = async () => {
  if ($('consent').returnValue !== 'yes') return;
  $('consent').returnValue = '';
  try { await newCall(); } catch (e) { return report(e); }
  ear = listen({
    lang: $('lang').value,
    onDraft: text => startEarly('unknown', text),
    onLine(text, lastVoice) { lastWords.push(lastVoice); sendLive(text).catch(report); },
    onStop(reason) { ear = null; $('mic').textContent = 'Listen to a real call'; if (reason) report(new Error(MIC_ERRORS[reason] || 'Listening stopped: ' + reason)); },
  });
  $('mic').textContent = 'Stop listening';
};

$('family').href = '/family/' + family;
if (!['localhost', '127.0.0.1'].includes(location.hostname)) { $('qr').src = `/api/family/${family}/qr.svg`; $('qr').hidden = false; $('scan').hidden = false; }
const checkLinked = () => { if (!document.hidden) api('/api/family/' + family, undefined, 'GET').then(showLinked, () => {}); };
checkLinked(); setInterval(checkLinked, 5000);
setLevel('READY');
window.speechSynthesis?.getVoices(); // some browsers load voices only after the first request

fetch('/api/scenarios').then(r => r.json()).then(list => {
  chosen = list[0];
  $('pick').replaceChildren(...list.map(s => {
    const b = el('button', '', s.title); b.type = 'button'; b.append(el('small', '', s.note)); b.setAttribute('aria-pressed', s === chosen);
    b.onclick = () => { chosen = s; [...$('pick').children].forEach(x => x.setAttribute('aria-pressed', x === b)); };
    return b;
  }));
});
