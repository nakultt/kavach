const $ = id => document.getElementById(id);
const family = location.pathname.split('/').pop();
const WHO = { caller: 'Caller', person: 'Your family member', unknown: 'On the call' };
const LISTENING = ['A call is going on', 'Kavach is listening. If it turns into a scam, the alert appears here.'];
let callId = null, worker = null, alerted = false;

function addLine(l) {
  const li = document.createElement('li'), who = document.createElement('span'), p = document.createElement('p');
  li.className = l.speaker; who.className = 'who'; who.textContent = WHO[l.speaker]; p.textContent = l.text;
  li.append(who, p); $('lines').append(li);
}
function say(title, message) { $('title').textContent = title; $('message').textContent = message; }
function nameScam(scam) { $('kind').hidden = !scam; if (scam) $('kind').textContent = 'Likely ' + scam.name; }
function setOffline(why) {
  document.body.toggleAttribute('data-offline', Boolean(why));
  if (!alerted) say(...(why ? ['Kavach cannot check this call', why + ' If you are worried, call them.'] : LISTENING));
}
function warn(text) { say('Call them now', text); navigator.vibrate?.([300, 100, 300]); }

const on = {
  waiting(title = 'No call right now', message = 'You will see it here when Kavach starts listening to a call.') { callId = null; alerted = false; document.body.removeAttribute('data-offline'); nameScam(null); document.body.dataset.level = 'READY'; $('lines').replaceChildren(); $('live').hidden = true; $('release').hidden = true; say(title, message); },
  practice() { on.waiting('A practice call is going on', 'Your family member is practising with an AI caller, so nobody is alerted. A real call will appear here.'); },
  snapshot(m) {
    callId = m.id; document.body.dataset.level = m.level; nameScam(m.scam); $('live').hidden = false;
    $('lines').replaceChildren(); m.lines.forEach(addLine); $('release').hidden = !m.paused;
    alerted = m.alerts.length > 0;
    if (alerted) warn(m.alerts.at(-1).text); else say(...LISTENING);
    setOffline(m.offline);
  },
  line: addLine,
  level: m => { document.body.dataset.level = m.level; },
  guardian: m => { alerted = true; warn(m.text); },
  verdict: m => { if (m.level === 'STOP') nameScam(m.scam); setOffline(m.offline); },
  paused: () => { $('release').hidden = false; },
  released: () => { $('release').hidden = true; $('title').textContent = 'Marked as safe to continue'; },
};
// The browser retries a dropped connection by itself, but gives up when the server answers with an error.
let source;
function connect() {
  source = new EventSource(`/api/family/${family}/events`);
  source.onmessage = e => { $('lost').hidden = true; const m = JSON.parse(e.data); if (m.type === 'waiting') on.waiting(); else on[m.type]?.(m); };
  source.onerror = () => { $('lost').hidden = false; if (source.readyState === EventSource.CLOSED) setTimeout(connect, 3000); };
}
connect();
// A page that was left may stay in the browser's memory. It must not keep its connection, and connects again when it comes back.
addEventListener('pagehide', () => source.close());
addEventListener('pageshow', e => { if (e.persisted) connect(); });
$('release').onclick = () => fetch(`/api/calls/${callId}/release?by=guardian`, { method: 'POST' });

// Alerts with the page closed.
const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const toBytes = key => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const phone = (method, path = '', body) => fetch(`/api/family/${family}/phone${path}`, { method, headers: { 'Content-Type': 'application/json' }, body });

function showAlerts(isOn, note) {
  $('alerts').textContent = isOn ? 'Turn off alerts on this phone' : 'Turn on alerts on this phone';
  $('alerts').hidden = false; $('alerts').dataset.on = isOn ? 'yes' : '';
  $('alerts-note').textContent = note || (isOn ? 'Alerts are on. This phone will be alerted even when this page is closed.' : 'With alerts on, this phone is alerted even when this page is closed.');
}
// Asks the server to link this phone. It answers yes only if the phone is linked already or a test alert went out.
async function link(subscription) {
  const r = await phone('POST', '', JSON.stringify(subscription));
  if (r.ok) return '';
  await subscription.unsubscribe();
  return ((await r.json().catch(() => ({}))).detail || 'Alerts could not be turned on.') + ' Keep this page open during calls.';
}
$('alerts').onclick = async () => {
  $('alerts').disabled = true;
  try {
    const active = await worker.pushManager.getSubscription();
    if ($('alerts').dataset.on) {
      if (active) { await phone('DELETE', '?endpoint=' + encodeURIComponent(active.endpoint)); await active.unsubscribe(); }
      showAlerts(false);
    } else if (await Notification.requestPermission() !== 'granted') {
      showAlerts(false, 'Alerts are blocked. Allow notifications for this site in your browser settings, then try again.');
    } else {
      const { key } = await (await fetch('/api/push-key')).json();
      await active?.unsubscribe();
      const problem = await link(await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(key) }));
      showAlerts(!problem, problem || 'Alerts are on. A test alert is on its way to this phone.');
    }
  } catch { showAlerts(false, 'This browser could not turn on alerts. Keep this page open during calls.'); }
  $('alerts').disabled = false;
};
// The server may have lost this phone since the last visit, so check with it before saying that alerts are on.
async function checkAlerts(ready) {
  worker = ready;
  const active = await worker.pushManager.getSubscription();
  const problem = active ? await link(active) : '';
  showAlerts(Boolean(active) && !problem, problem && 'Alerts had stopped working on this phone. Turn them on again.');
}
if (supported) navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(checkAlerts).catch(() => {});
else $('alerts-note').textContent = 'This browser cannot show alerts with the page closed. Keep this page open during calls. On iPhone, add it to your Home Screen first.';
