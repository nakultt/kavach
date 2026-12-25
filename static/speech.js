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

export function browserSays(text) {
  const lang = languageOf(text), voices = window.speechSynthesis?.getVoices() || [];
  const voice = voices.find(v => v.lang.replace('_', '-') === lang) || voices.find(v => v.lang.startsWith(lang.slice(0, 2)));
  if (!voice) return Promise.resolve(false);
  return new Promise(resolve => {
    const words = new SpeechSynthesisUtterance(text);
    words.lang = lang; words.voice = voice; words.onend = words.onerror = () => resolve(true);
    speechSynthesis.speak(words); setTimeout(resolve, LONGEST, true);
  });
}

// One piece of advice, made by Kokoro on the server. Resolves to an address to play, or null.
export async function adviceSound(call, n) {
  try {
    const r = await fetch(`/api/calls/${call}/advice/${n}/voice`);
    return r.status === 200 ? URL.createObjectURL(await r.blob()) : null;
  } catch { return null; }
}
