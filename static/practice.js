// The turns of a practice call: the AI caller speaks, the person answers, and so on until somebody hangs up.
// This file touches no page elements, so tests/practice.test.mjs can check it without a browser.

// turn({ answer, silent }): the caller's next sentences as they come, { n, text, over }. The last one of the call has no text.
// think(answer): the person may have finished, so the caller can start on a reply. It costs nothing if they go on.
// speak(sentence): plays it. Done when it has been heard, or cut off.
// hear(on): turns the microphone on or off.
// sendLine(speaker, text): gives a line to Kavach. Done when the call may go on.
// onEnd(reason): called once. 'over': the caller hung up. 'silence', 'failed', or the reason given to stop().
const LONGEST = 2000; // characters of an answer that the server takes for the caller. Kavach gets all of it.

export function converse({ turn, think, speak, hear, sendLine, onEnd, answerPause, silence }) {
  let ended = false, halted = false;
  const microphone = on => { if (!ended) hear(on); }; // after the end it may belong to another call
  let parts = [], typed = false, timer, finish = null; // the person's answer so far, and how to end their turn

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
  function wait() {
    clearTimeout(timer);
    if (finish) timer = setTimeout(finish, !parts.length ? silence : typed ? 0 : answerPause);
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
    talking() { wait(); }, // the person is still speaking or typing
    answer(text, whole = false) { // a part of the answer, or all of it
      if (ended) return;
      parts.push(text); typed ||= whole;
      if (!whole) think(parts.join(' ').slice(-LONGEST));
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
