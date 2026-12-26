// Which of the browser's voices speaks when there is no Kokoro sound. Run: node --test tests/speech.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { languageOf, voicesFor } from '../static/speech.js';

const voice = (name, lang) => ({ name, lang });
const EDGE = [voice('Microsoft Ravi - English (India)', 'en-IN'), voice('Microsoft Heera - English (India)', 'en-IN'), voice('Microsoft David - English (United States)', 'en-US'),
  voice('Microsoft Neerja Online (Natural) - English (India) (Preview)', 'en-IN'), voice('Microsoft Neerja Online (Natural) - English (India)', 'en-IN'),
  voice('Microsoft Prabhat Online (Natural) - English (India)', 'en-IN'), voice('Microsoft Swara Online (Natural) - Hindi (India)', 'hi-IN')];
const names = (voices, lang) => voicesFor(voices, lang).map(v => v.name);

test('natural voices come before the robotic ones, whatever the browser lists first', () => {
  assert.deepEqual(names(EDGE, 'en-IN').slice(0, 2), ['Microsoft Neerja Online (Natural) - English (India)', 'Microsoft Prabhat Online (Natural) - English (India)']);
});
test('a good voice from elsewhere is better than a robotic one from India', () => {
  assert.equal(names([voice('Microsoft Ravi - English (India)', 'en-IN'), voice('Google UK English Female', 'en-GB')], 'en-IN')[0], 'Google UK English Female');
});
test('no voice is used for a language it cannot speak', () => {
  assert.deepEqual(names(EDGE, 'ta-IN'), []);
  assert.deepEqual(names([voice('Android voice', 'en_IN')], 'en-IN'), ['Android voice']);
});
test('the script tells the language', () => {
  assert.deepEqual(['Hang up now.', 'फ़ोन काट दीजिए।'].map(languageOf), ['en-IN', 'hi-IN']);
});
