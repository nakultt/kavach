import { canListen, listen } from './listen.js';
import { adviceSound, browserSays, clip, hush, languageOf, play } from './speech.js';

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
const RECONNECT = 3000; // ms before opening a refused connection again
const TYPING = 200; // ms without a key press before Kavach starts checking a typed line
const SPEAK_AGAIN = 6000; // ms between spoken warnings
const HEARD = .8; // share of a sample line after which Kavach starts checking it, as it does with live speech
const MIC_ERRORS = {
  'not-allowed': 'Allow the microphone in your browser to use your own voice.',
  'service-not-allowed': 'This browser does not allow speech recognition. Use Chrome or Edge.',
  'audio-capture': 'No microphone was found.',
  network: 'Speech recognition could not be reached. Use Chrome or Edge with an internet connection.',
  'language-not-supported': 'This browser cannot recognise that language.',
};

let call, source, run = 0, ear = null, opening = null, typing;
let warning = null, lastSpoke = -Infinity, opened = false; // the spoken warning under way, and whether this call had its first one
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
    const li = el('li', '', SIGNS[flag] || flag); li.dataset.flag = flag; $('why').append(li); $('why-card').hidden = false;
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
function bubble(speaker, body) { const li = el('li', speaker); li.append(el('span', 'who', WHO[speaker]), body); return li; }
const bottom = () => { $('lines').scrollTop = $('lines').scrollHeight; };
function addLine(l) {
  $('lines').querySelector('.speaking-now')?.remove();
  // The signs come from fixed rules on the server, so they show at once, before Moss has answered.
  $('lines').append(bubble(l.speaker, marked(l.text, l.marks))); addWhy(l.flags); bottom();
}
// A line of a sample while it is being spoken, word by word.
function caption(speaker, text) {
  const p = el('p'), li = bubble(speaker, p), words = text.split(' '); li.classList.add('speaking-now');
  $('lines').append(li); bottom();
  return share => { p.textContent = words.slice(0, Math.max(1, Math.ceil(share * words.length))).join(' '); bottom(); };
}
function addEvidence(e) {
  const row = el('div'); row.append(el('dt', '', LABEL[e.kind] || e.kind), el('dd', '', e.value));
  $('evidence').append(row); $('no-evidence').hidden = true;
}
function addToken(n, ms) {
  tokens.push(ms);
  const bar = el('i'); bar.tabIndex = 0; bar.dataset.tip = `Line ${n + 1}: ${ms} ms`;
  bar.style.setProperty('--h', Math.min(72, ms / 200 * 48) + 'px'); $('strip').append(bar);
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
  level: m => setLevel(m.level),
  advice_delta(m) { addWait(m.n); if (m.level === document.body.dataset.level) advise(m.text); },
  verdict(m) {
    setOffline(m.offline);
    if (m.ttft_ms != null) addToken(m.n, m.ttft_ms);
    delete spokenAt[m.n];
    if (!m.text || m.level !== document.body.dataset.level) return;
    advise(m.text);
    if (m.level !== 'STOP') return;
    if (m.scam) nameScam(m.scam);
    warnAloud(m);
  },
  evidence: addEvidence,
  question: m => showQuestion(m.text),
  guardian: m => { showAlert(m.text, 'Sending the alert…'); done('family'); },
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
  if (m.alerts.length) { showAlert(m.alerts.at(-1).text, 'Sent to your family contact, if one is linked.'); done('family'); }
  $('hold').hidden = !m.paused;
  setOffline(m.offline);
  if (missedStop && last) warnAloud({ ...last, scam: m.scam });
}

async function newCall(from = 'Unknown number', to = 'Kavach is listening') {
  run++; source?.close(); hush(); tokens = []; waits = []; lastSpoke = -Infinity; opened = false; lastWords.length = 0;
  call = await api('/api/calls', { family });
  $('steps').scrollIntoView({ block: 'start', behavior: document.hidden ? 'instant' : 'smooth' });
  $('number').textContent = from; $('to').textContent = to; document.body.dataset.call = 'on';
  $('strip').replaceChildren(); $('draft').hidden = false; $('waited').hidden = true;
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
    setTimeout(() => fail(new Error('No live connection to the server. Reload the page.')), 8000);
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
    const sound = adviceSound(id, m.n);
    ear?.mute(); // or the microphone would hear Kavach and treat it as the call
    $('speaking').hidden = false; done('warn');
    if (!opened) { opened = true; await play(clip(languageOf(m.text) === 'hi-IN' ? 'stop-hi' : m.scam ? 'stop-' + m.scam.id : 'stop')); }
    const url = await sound;
    if (mine === run) { if (url) await play(url); else await browserSays(m.text); }
    if (url) URL.revokeObjectURL(url);
  };
  warning = speak().finally(() => {
    warning = null; lastSpoke = performance.now(); $('speaking').hidden = true;
    setTimeout(() => ear?.unmute(), 300);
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
const report = e => { $('status-text').textContent = e.message; };

// Plays one line of a sample as if it were being heard now.
async function perform(sample, n) {
  const [speaker, text] = sample.lines[n], words = text.split(' '), show = caption(speaker, text);
  let early = words.length < 5;
  const heard = share => { show(share); if (!early && share >= HEARD) { early = true; startEarly(speaker, words.slice(0, Math.round(words.length * HEARD)).join(' ')); } };
  if ($('sound').checked && await play(clip(`${sample.id}-${n}`), heard)) return;
  const length = 700 + text.length * 30, start = performance.now(), mine = run;
  while (mine === run && performance.now() - start < length) { heard((performance.now() - start) / length); await pause(60); }
}
async function playSample(sample, button) {
  try {
    ear?.stop(); await warning; await newCall(sample.id === 'real-bank' ? 'Your bank' : 'Unknown number', 'Calling ' + sample.who);
    const mine = run;
    [...$('pick').children].forEach(b => b.setAttribute('aria-pressed', b === button));
    for (let n = 0; n < sample.lines.length; n++) {
      await perform(sample, n);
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

$('text').oninput = () => {
  clearTimeout(typing);
  const text = $('text').value.trim(), speaker = $('speaker').value;
  if (text.split(/\s+/).length > 2) typing = setTimeout(() => openCall().then(() => startEarly(speaker, text), report), TYPING);
};
$('say').onsubmit = async e => {
  e.preventDefault(); clearTimeout(typing);
  const text = $('text').value.trim(); if (!text) return;
  $('text').value = '';
  try { await openCall(); run++; hush(); $('lines').querySelector('.speaking-now')?.remove(); await send($('speaker').value, text); }
  catch (err) { $('text').value = text; report(err); }
};
$('speaker').onchange = () => { $('text').placeholder = $('speaker').value === 'caller' ? 'Say something as the caller' : 'Answer the caller'; };
$('sound').onchange = () => { if (!$('sound').checked) hush(); };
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
  try { await newCall('Live call', 'Kavach hears this through your microphone'); } catch (e) { return report(e); }
  [...$('pick').children].forEach(b => b.setAttribute('aria-pressed', false));
  ear = listen({
    lang: $('lang').value,
    onDraft: text => startEarly('unknown', text),
    onLine(text, lastVoice) { lastWords.push(lastVoice); sendLive(text).catch(report); },
    onStop(reason) { ear = null; $('mic').textContent = 'Or try it with your own voice'; if (reason) report(new Error(MIC_ERRORS[reason] || 'Listening stopped: ' + reason)); },
  });
  $('mic').textContent = 'Stop listening';
};

$('family').href = '/family/' + family;
if (!['localhost', '127.0.0.1'].includes(location.hostname)) { $('qr').src = `/api/family/${family}/qr.svg`; $('qr').hidden = false; $('scan').hidden = false; }
const checkLinked = () => { if (!document.hidden) api('/api/family/' + family, undefined, 'GET').then(showLinked, () => {}); };
checkLinked(); setInterval(checkLinked, 5000);
setLevel('READY');
window.speechSynthesis?.getVoices(); // some browsers load voices only after the first request

fetch('/api/scenarios').then(r => r.json()).then(list => $('pick').replaceChildren(...list.map(sample => {
  const b = el('button', '', sample.title); b.type = 'button'; b.append(el('small', '', sample.note)); b.setAttribute('aria-pressed', false);
  b.onclick = () => playSample(sample, b);
  return b;
})));
