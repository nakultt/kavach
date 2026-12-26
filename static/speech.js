// Everything Kavach says or plays. Ready-made Kokoro clips start at once; Kokoro on the server says the rest.
// When there is no Kokoro sound for a sentence, the browser's own voice reads it.

const LANGS = [[/[\u0900-\u097F]/, 'hi-IN'], [/[\u0980-\u09FF]/, 'bn-IN'], [/[\u0B80-\u0BFF]/, 'ta-IN'], [/[\u0C00-\u0C7F]/, 'te-IN']];
const LONGEST = 20000; // ms before giving up on a sound that never ends
let playing = null;

export const clip = name => `/static/voice/${name}.mp3`;
export const languageOf = text => LANGS.find(([script]) => script.test(text))?.[1] || 'en-IN';

export function hush() {
  playing?.(); playing = null;
  window.speechSynthesis?.cancel();
}

// Plays a sound to its end. onProgress gets the share that has been heard, from 0 to 1. Resolves to false if it could not play.
export function play(url, onProgress = () => {}) {
  hush();
  return new Promise(resolve => {
    const audio = new Audio(url);
    const tick = setInterval(() => { if (audio.duration) onProgress(audio.currentTime / audio.duration); }, 60);
    const limit = setTimeout(() => end(true), LONGEST);
    const end = heard => { clearInterval(tick); clearTimeout(limit); audio.pause(); if (playing === stop) playing = null; resolve(heard); };
    const stop = () => end(true);
    playing = stop;
    audio.onended = () => end(true);
    audio.onerror = () => end(false);
    audio.play().catch(() => end(false));
  });
}

// The browser's voices for a language, best first. The robotic ones that come with Windows are usually listed first.
export function voicesFor(voices, lang) {
  const score = ({ name, lang: own }) => (/natural|google|premium|enhanced/i.test(name) ? 4 : 0) + (own.replace('_', '-') === lang ? 2 : 0) - (/preview/i.test(name) ? 1 : 0);
  return voices.filter(v => v.lang.startsWith(lang.slice(0, 2))).sort((a, b) => score(b) - score(a));
}

// speaker: 0 for Kavach, 1 for the AI caller, so that the two do not sound the same. Resolves to false if there is no voice.
export function browserSays(text, speaker = 0) {
  const lang = languageOf(text), voices = voicesFor(window.speechSynthesis?.getVoices() || [], lang), voice = voices[speaker] || voices[0];
  if (!voice) return Promise.resolve(false);
  return new Promise(resolve => {
    const words = new SpeechSynthesisUtterance(text);
    words.lang = lang; words.voice = voice; words.onend = words.onerror = () => resolve(true);
    speechSynthesis.speak(words); setTimeout(resolve, LONGEST, true);
  });
}

// A sentence that Kokoro makes on the server. Resolves to an address to play, or null.
export async function soundFrom(path) {
  try {
    const r = await fetch(path);
    return r.status === 200 ? URL.createObjectURL(await r.blob()) : null;
  } catch { return null; }
}
