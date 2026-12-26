// The turns of a practice call: the AI caller speaks, the person answers, and so on until somebody hangs up.
// This file touches no page elements, so tests/practice.test.mjs can check it without a browser.

// turn({ answer, silent }): the caller's next sentences as they come, { n, text, over }. The last one of the call has no text.
// think(answer): the person may have finished, so the caller starts on a reply. Done when its voice can start.
// speak(sentence): plays it. Done when it has been heard, or cut off.
// hear(on): turns the microphone on or off.
// sendLine(speaker, text): gives a line to Kavach. Done when the call may go on.
// onEnd(reason): called once. 'over': the caller hung up. 'silence', 'failed', or the reason given to stop().
// silence: ms without a word before the caller asks whether anybody is there.
// pause(answer): ms to wait after an answer, in case the person goes on.
// quiet(): ms since the microphone last heard a voice.
const LONGEST = 2000; // characters of an answer that the server takes for the caller. Kavach gets all of it.
const QUIET = 350; // ms without a voice in the microphone before the person has finished
const NOISY = 700; // ms to wait for that at most, because a room can be loud
const LATE = 1500; // ms to wait for the caller's voice before the turn goes on without it
const PAUSE = 250, HESITATION = 1100; // ms to wait for more after an answer that sounds finished, and after one that does not
const UNSENT = 2000; // ms that words which have been heard may take to become an answer

// Words that nobody stops at: the person is only looking for the next one. After some of them a sentence can end,
// as in "Where are you calling from" and "Yes, it is".
const GOES_ON = /(?:^|\s)(?:and|but|or|because|if|while|the|an?|my|your|our|their|his|her|of|u[hm]+|er+|h?mm+|i|we|i'm|it's|like)[\s.,…-]*$/i;
const MAY_GO_ON = /(?:^|\s)(?:to|from|with|for|at|by|in|is|are|was)[\s.,…-]*$/i;
const ENDS = /\b(?:who|what|where|which|why|how)\b(?:\s+\S+){0,7}\s*$|\b(?:it|that|this|he|she|there|you|they) (?:is|are|was)[\s.]*$/i;
export const pauseAfter = answer => GOES_ON.test(answer) || (MAY_GO_ON.test(answer) && !ENDS.test(answer)) ? HESITATION : PAUSE;

export function converse({ turn, think, speak, hear, sendLine, onEnd, silence, pause = pauseAfter, quiet = () => Infinity }) {
  let ended = false, halted = false;
  const microphone = on => { if (!ended) hear(on); }; // after the end it may belong to another call
  let parts = [], typed = false, timer, finish = null; // the person's answer so far, and how to end their turn
  let reply, waits = 0; // the caller's next words while they are being prepared, and how often the wait for the end began again
  const later = ms => new Promise(resolve => setTimeout(resolve, ms));

  function stop(reason) {
    if (ended) return;
    microphone(false); ended = true; clearTimeout(timer); finish?.(); onEnd(reason);
  }

  // Each sentence goes to Kavach once it has been heard, and the caller talks on while Kavach checks it.
  async function callerSpeaks(request, checks) {
    let over = false, said = false;
    halted = false;
    for await (const sentence of turn(request)) {
      if (ended) return;
      if (halted) break;
      over = sentence.over;
      if (over) break;
      await speak(sentence);
      if (ended) return;
      if (halted) break; // cut off by Kavach, so it was never quite said
      said = true; checks.push(sendLine('caller', sentence.text));
    }
    if (!over && !halted) microphone(true); // at once, because people answer before Kavach has finished
    await Promise.all(checks);
    if (ended) return;
    if (over) return stop(said ? 'over' : 'failed');
    if (halted && !said) return callerSpeaks(request, []); // cut off before a word, so the person still waits for a reply
    microphone(true);
  }

  // The person's turn is over after a pause, at once if they typed, or when they have said nothing for long.
  // unsent: more words have been heard, and will come as a part of the answer.
  function wait(unsent = false) {
    clearTimeout(timer); const mine = ++waits;
    if (finish) timer = setTimeout(over, !parts.length ? silence : typed ? 0 : unsent ? UNSENT : pause(parts.join(' ')), mine);
  }
  // The microphone stays on until the caller's voice can start. Whoever goes on before that is not cut off.
  async function over(mine) {
    if (parts.length && !typed) {
      for (let ms = 0; ms < NOISY && quiet() < QUIET; ms += 50) { await later(50); if (mine !== waits) return; }
      await Promise.race([reply, later(LATE)]);
    }
    if (mine === waits) finish?.();
  }
  async function personAnswers() {
    await new Promise(resolve => { finish = resolve; wait(); });
    finish = null; clearTimeout(timer); microphone(false);
    const answer = parts.join(' ');
    parts = []; typed = false;
    return answer;
  }

  (async () => {
    let request = { answer: '', silent: false }, silences = 0;
    const checks = [];
    while (!ended) {
      await callerSpeaks(request, checks.splice(0));
      if (ended) return;
      const answer = await personAnswers();
      if (ended) return;
      silences = answer ? 0 : silences + 1;
      if (silences > 1) return stop('silence');
      if (answer) checks.push(sendLine('person', answer));
      request = { answer: answer.slice(-LONGEST), silent: !answer };
    }
  })().catch(() => stop('failed'));

  return {
    stop,
    halt() { halted = true; }, // Kavach steps in: the caller says no more in this turn
    talking() { wait(true); }, // the person is still speaking or typing
    answer(text, whole = false) { // a part of the answer, or all of it
      if (ended) return;
      parts.push(text); typed ||= whole;
      if (!whole) reply = think(parts.join(' ').slice(-LONGEST));
      wait();
    },
  };
}

// What the person learns when the call is over.
// lines: how many the caller said. unchecked: how many of the call's lines only the fixed rules have seen.
export function resultOf({ title, scam, level, stopped_by, lines, unchecked }) {
  const [mark, text] = level === 'STOP'
    ? scam ? ['right', `Kavach told you to hang up after: “${stopped_by}”`] : ['wrong', `Kavach was wrong to stop it after: “${stopped_by}”`]
    : !lines ? ['unsure', 'The call ended before the caller had said anything.']
    : unchecked ? ['unsure', 'Kavach could not check the whole call, because Moss was not available.']
    : scam
      ? ['unsure', level === 'WATCH' ? 'The call ended when Kavach had only asked you to be careful.' : 'The call ended before Kavach had noticed anything.']
      : ['right', level === 'WATCH' ? 'Kavach asked you to be careful, but did not stop the call.' : 'Kavach stayed quiet, as it should.'];
  return { mark, title: `It was a ${title.toLowerCase()}`, text };
}
