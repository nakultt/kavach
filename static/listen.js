// Live listening: turns speech into short transcript lines as early as possible.

const DRAFT = 150; // ms without new words before Kavach starts checking the line
const SETTLE = 500; // ms without new words before the line is sent, sooner than the browser's own "final" result
const LONGEST = 4000; // ms a word may wait when someone talks without a pause
const PIECE = 400; // characters the server accepts in one line
const TOO_SHORT = 1000; // a recognition session shorter than this has failed
const TICK = 20;

const Engine = () => window.SpeechRecognition || window.webkitSpeechRecognition;
export const canListen = () => Boolean(Engine());

// Calls mark() with the time whenever the microphone hears a voice, and show() with its loudness all the time. Returns a function that stops it.
async function watchVoice(mark, show) {
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  const audio = new AudioContext();
  const node = audio.createAnalyser();
  const wave = new Float32Array((node.fftSize = 512));
  audio.createMediaStreamSource(mic).connect(node);
  let floor = 0.01;
  const tick = setInterval(() => {
    node.getFloatTimeDomainData(wave);
    const level = Math.sqrt(wave.reduce((sum, v) => sum + v * v, 0) / wave.length);
    floor += (level - floor) * (level < floor ? 0.2 : 0.002); // follows the room's background noise
    if (level > floor * 3 + 0.004) mark(performance.now());
    show(level);
  }, TICK);
  return () => { clearInterval(tick); mic.getTracks().forEach(t => t.stop()); audio.close(); };
}

// settle: ms without new words before a line is sent.
// onDraft(text): the line so far, so that the check can start while it is still being spoken.
// onLine(text, lastVoice): lastVoice is when the microphone last heard a voice, or null if that is not known.
// onWords(text): the words so far that have not been sent, each time some come in.
// onLevel(level): how loud the microphone is, about 0 to 0.3.
// onStop(reason): reason is empty when stop() was called, else the browser's error code.
export function listen({ lang, settle = SETTLE, onDraft, onLine, onWords = () => {}, onLevel = () => {}, onStop }) {
  let wanted = true, muted = false, engine, timer, drafting, started, failures = 0;
  // Every word of this session in order, how many were sent, and since when the first unsent one waits.
  // One count over all results, because the browser moves words from one result to the next while it listens.
  let heard = [], sent = 0, waiting = null;
  let lastVoice = null, stopWatching = () => {};

  const hush = () => { clearTimeout(timer); clearTimeout(drafting); };
  function pieces() {
    const lines = [''];
    for (const word of heard.slice(sent)) {
      if (lines.at(-1).length + word.length >= PIECE) lines.push('');
      lines.push(`${lines.pop()} ${word}`.trim().slice(0, PIECE));
    }
    return lines.filter(Boolean);
  }
  function flush() {
    hush();
    const lines = pieces();
    sent = heard.length; waiting = null;
    lines.forEach(line => onLine(line, lastVoice));
  }
  function draft() {
    const lines = pieces();
    if (lines.length === 1 && lines[0].includes(' ')) onDraft(lines[0]);
  }

  function begin() {
    if (!wanted || muted) return;
    heard = []; sent = 0; waiting = null; started = performance.now();
    const mine = engine = new (Engine())(); // an engine that was switched off may still report its end after the next one has begun
    engine.lang = lang; engine.continuous = true; engine.interimResults = true;
    engine.onresult = e => {
      heard = Array.from(e.results).flatMap(r => r[0].transcript.trim().split(/\s+/).filter(Boolean));
      sent = Math.min(sent, heard.length); // the browser may take words back
      hush();
      if (sent === heard.length) return;
      onWords(heard.slice(sent).join(' '));
      waiting ??= performance.now();
      if (e.results[e.results.length - 1].isFinal || performance.now() - waiting > LONGEST) flush();
      else { drafting = setTimeout(draft, DRAFT); timer = setTimeout(flush, settle); }
    };
    engine.onerror = e => { if (!['no-speech', 'aborted'].includes(e.error)) stop(e.error); };
    // Browsers end a session after a silence. A guardian must keep listening, so start the next one.
    engine.onend = () => {
      if (mine !== engine) return;
      flush();
      if (!wanted || muted) return;
      failures = performance.now() - started < TOO_SHORT ? failures + 1 : 0;
      if (failures > 5) stop('ended'); else setTimeout(begin, 100);
    };
    engine.start();
  }

  function stop(reason = '') {
    if (!wanted) return;
    wanted = false; hush(); engine?.abort(); stopWatching(); onStop(reason);
  }

  watchVoice(t => { lastVoice = t; }, onLevel).then(end => { if (wanted) stopWatching = end; else end(); }, () => {});
  begin();
  return {
    stop: () => { flush(); stop(); },
    mute() { if (!muted) { flush(); muted = true; engine?.abort(); } }, // while Kavach itself is speaking
    unmute() { if (muted) { muted = false; begin(); } },
    quiet: () => lastVoice === null ? Infinity : performance.now() - lastVoice, // ms since the microphone last heard a voice
  };
}
