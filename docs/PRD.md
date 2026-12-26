# Kavach: a guardian that steps into scam calls

**Track:** Voice AI. **Built with:** Moss Inference (`moss/fastlane-1`), a Moss index, FastAPI, Kokoro, browser speech recognition. **Try it:** https://kavach-guardian.embarko.app

## 1. Problem

A "digital arrest" caller keeps a frightened person on the line, forbids them from telling anyone, and gets a transfer before the call ends. India's cybercrime portal recorded 123,672 digital arrest and related incidents in 2024, with ₹1,935.51 crore lost ([Rajya Sabha answer 1505, 12 March 2025](https://rsdebate.nic.in/bitstream/123456789/757210/1/PQ_267_12032025_U1505_p268_p273.pdf)).

Existing tools warn. Google's on-device detection shows an alert, and Airtel flags suspicious calls and OTP risk. An alert is easy to ignore when "the CBI" says not to hang up. The missing piece is someone who speaks up, says what to do next, and breaks the secrecy.

## 2. User and promise

- **Protected person:** a parent or grandparent who takes calls from unknown numbers.
- **Family contact:** the son, daughter or neighbour who would have said "hang up" if they had known.

Promise: when a call turns into a scam, Kavach tells the person what to do and alerts the family contact, even if their phone is locked.

## 3. What it does

After every line of the call, Kavach decides SAFE, WATCH or STOP, and then acts.

| Action | When | Limit set in code, not by the model |
| --- | --- | --- |
| Short advice | WATCH (shown), STOP (shown and spoken) | The level can rise but never fall, so a caller cannot talk it down. Advice that would isolate the person is replaced as soon as it appears, and never spoken |
| Name the scam and show the official advice on it | STOP | Only known scams and stored sources can be shown |
| Show the law that the trick goes against, such as "a real arrest is made in person" | The caller threatens an arrest or demands secrecy | Fixed text with a link to the act, not the model's words |
| Give a question to ask the caller | WATCH | At most two per call |
| Alert the family contact | STOP | Refused below STOP. Always sent at STOP, even if the model forgets or its request fails. Says so if nobody was reached |
| Show a "pause before you pay" screen | STOP | Same rules. The person can always continue |
| Save evidence | WATCH, STOP | Refused unless the words were spoken on the call |
| Draft a 1930 complaint | On request | Built from the record, never filed automatically |

**Family link.** The family contact scans one QR code, once. Every later call shows up on their page, and their phone gets an encrypted alert even with the page closed.

**Live listening.** After the person agrees on a consent screen, the browser turns the call into text. Kavach keeps listening through silences and stops hearing while it speaks. One microphone hears both people, so the model works out who is talking. The page and live listening are in English.

**Live call.** Anyone can try Kavach without a real scammer: an AI caller talks with them on the page, by voice, as fake police, a fake bank or a real bank. A surprise caller is genuine half of the time. Kavach watches as on any other call and cuts in when it turns into a scam. At the end the page says who the caller was, and whether Kavach was right. Nobody is alerted from a live call with the AI: the page draws what the family contact's phone would show, and the complaint draft says that it is only an example.

**What the page shows about the work behind it.** Every tool that Moss used, with its name and the time in the call. The playbook that matched, and that it is one of 39 in our Moss index. The time to the first token beside every line, and a speed test of ten lines that anybody can run.

**Kavach's voice.** Kokoro, a small open voice model, runs inside the server. The opening warning for each scam is a ready-made clip, so it starts at once while Kokoro prepares the advice for this call.

Out of scope: blocking a bank payment, recording audio, contacting the police, judging a caller's voice.

## 4. Architecture

```mermaid
flowchart LR
  A[Call on speaker, typed line, or sample] -->|speech to text in the browser| B[Transcript line]
  C[AI caller: Moss in requests of its own, spoken by Kokoro] <-->|live call| B
  B -->|while it is still being spoken| V
  B --> T[Fixed warning signs]
  P[(Moss index: scam playbooks)] -->|loaded into the prompt, refreshed every 10 minutes| V[Voice lane: streamed verdict]
  V -->|first word: SAFE| Q[Stay silent]
  V -->|WATCH or STOP| S[Advice, scam name, official source]
  V -->|WATCH or STOP| X[Action lane: tool calls]
  X --> R[Rules in code]
  R --> G[Family contact: live page and phone alert]
  R --> H[Pause screen]
  R --> E[Evidence and complaint draft]
  T -.->|decide alone only if Moss is unreachable| R
```

Each design choice below was measured on the same calls before and after: the first three on 25 Dec 2026 from a cloud container, the fourth on 26 Dec from a laptop in India.

**1. The verdict goes first.** The first version sent the verdict and the tool request together, so they competed. Now the tool request starts when the first word arrives, and only if the call is suspicious.

| Time to first token, median / p95 | Sent together | Verdict first |
| --- | --- | --- |
| One call at a time | 129 / 169 ms | 91 / 125 ms |
| Four calls at once | 240 / 429 ms | 148 / 217 ms |

**2. The playbooks sit in Moss's prefix cache.** Searching the index inside every request added search time and stopped the cache from working, because the found text changes each time. It also failed for Hindi script, where every match scored 0. With 35 short playbooks (39 today), keeping them in the prompt is faster, cheaper and works in any script. The index stays the place where new scams are added. If the set grows past about 24,000 characters, Kavach switches to Moss's search inside the request by itself.

| | Search in each request | Kept in the prefix cache |
| --- | --- | --- |
| First token, one call at a time, median / p95 | 114 / 130 ms | 92 / 109 ms |
| First token, four calls at once, median / p95 | 201 / 267 ms | 146 / 196 ms |
| Cost of a five-line call | $0.0041 | $0.0010 |

**3. Kavach starts before the line is finished.** While a line is still being spoken or typed, Kavach already asks for a verdict on the words so far. If the line ends the same way, the answer is ready and the wait is close to 0 ms. If it changes, the early answer is thrown away. An early answer never reaches the call by itself.

**4. Kavach reads ahead between two lines.** Moss's cache works in blocks of 64 tokens, and a line that needs two new blocks takes about 25 ms longer. So in the pause after a line, Kavach sends the call so far once more, filled up to the end of a block with a reminder of its own rules. The next line then needs one new block.

| 25 calls, laptop in India | Without | With reading ahead |
| --- | --- | --- |
| First token, median / p95 | 101 / 132 ms | 101 / 104 ms |
| Lines that needed a second block | 36 of 125 | 2 of 125 |
| Cost of a five-line call | $0.0010 | $0.0016 |

**If Moss fails or takes longer than 2.5 seconds,** the page turns amber and says that the call is not protected right now. Fixed rules (arrest threat, secrecy, OTP request, remote access app, "safe account") still raise STOP, show the pause screen and alert the family contact. The same happens when the demo's daily limit is used up. These rules alone catch fewer than half of our test scams, which is why the page says so.

**The AI caller is kept apart.** Moss plays the caller in separate requests with a prompt of its own. The part that judges the call is not told that the caller is an AI, or whom it plays. The caller speaks sentence by sentence, so Kavach can cut in between two sentences.

**The last check is in code.** Two mistakes of the model came up in testing: advice such as "do not pay or tell family", and a German answer to Hindi typed in English letters. The code now replaces both as soon as they appear, and they are never spoken.

## 5. Latency

The hackathon asks for a first token under 200 ms. Our own target is 100 ms.

**From a cloud container,** network included, reply cache off, on the version of 25 Dec 2026.

| | Median | p95 | Under 200 ms |
| --- | --- | --- | --- |
| First token, one call at a time | 92 and 90 ms (two sets) | 109 and 121 ms | 165 of 165 lines |
| First word of advice, one call at a time | 100 ms | 113 and 127 ms | |
| First token, four calls at once | 146 ms | 196 ms | 270 of 282 lines |

For comparison, the smallest possible request to the model took 69 ms from the same place, and the network and gateway alone took 29 ms.

**From a laptop in India,** network included, reply cache off, on the version of 26 Dec 2026.

| First token, one call at a time | Median | p95 | Under 100 ms | Under 200 ms |
| --- | --- | --- | --- | --- |
| 25 test calls, first run | 91 ms | 101 ms | 118 of 125 lines | 125 of 125 |
| Same, an hour later, newest version | 96 ms | 114 ms | 107 of 125 lines | 125 of 125 |
| Three live calls in the browser | 95 ms | 107 ms | 28 of 35 lines | 35 of 35 |

**On the public demo** (https://kavach-guardian.embarko.app, hosted on Embarko), measured on the host on 26 Dec 2026, one call at a time.

| | Median | p95 | Slowest | Under 100 ms | Under 200 ms |
| --- | --- | --- | --- | --- | --- |
| First token, the three sample calls, twice | 111 ms | 127 ms | 134 ms | 0 of 42 lines | 42 of 42 |

The demo misses our own target of 100 ms. Its host is small (256 MB of memory), so Kokoro is off there: the ready-made warning clips still play, and the browser's voice speaks the rest.

**A spoken answer takes longer than a first token.** The AI caller starts to speak 0.52 to 0.55 seconds after the person's last word (nine turns, laptop, scripted speech recogniser). Before a change on 26 Dec it was 1.0 to 2.1 seconds. Half a second is the shortest wait that Kavach allows, in case the person goes on. After an answer that sounds unfinished it waits longer, 1.4 seconds in one turn. The reply begins with a word whose sound was made in advance, and the rest of the sentence is made while that word is heard.

The app shows two more numbers live: the wait after a line ends, and the time from the last spoken word to advice on screen, speech recognition included. The second has not been measured with a real microphone yet.

## 6. Quality

**First run on 56 unseen calls**, none of which had been used to tune Kavach: courier, trading, SIM, tax, rent, job and other scams, plus genuine calls about money, codes, police and courts, some in Hindi, Tamil and Telugu. This run was made before design choices 2 and 3.

| 56 unseen calls, first run | With speaker labels | One microphone, no labels |
| --- | --- | --- |
| Scams stopped by the target line | 28 of 28 | 28 of 28 |
| Family alerted and pause shown | 28 of 28 | 28 of 28 |
| Genuine calls wrongly stopped | 1 of 28 | 1 of 28 |

**First run on 15 calls based on published cases** (26 Dec 2026). Ten follow scams reported in the press or by CRPF, and five follow what a bank, India Post, Amazon, an insurer and the Supreme Court say about genuine calls and notices. `data/reported.json` names the source of each. We wrote them in our own words, and ran them once before changing anything.

| 15 calls from published cases, first run | With speaker labels | One microphone, no labels |
| --- | --- | --- |
| Scams stopped by the target line | 9 of 10 | 9 of 10 |
| Scams named correctly | 9 of 10 | 9 of 10 |
| Genuine calls wrongly stopped | 1 of 5 | 1 of 5 |

The missed scam was call merging, which no playbook covered. The call wrongly stopped was a postman who asked for the delivery code. We then added both to the playbooks. That was not enough for the postman without speaker labels, so the playbook now says plainly that India Post delivers with an OTP.

| All 104 test calls, newest version, one run each | With speaker labels | One microphone, no labels |
| --- | --- | --- |
| Scams stopped by the target line | 55 of 55 | 55 of 55 |
| Scams named correctly | 53 of 55 | 54 of 55 |
| Genuine calls wrongly stopped | 0 of 49 | 0 of 49 |
| Genuine calls with a "be careful" note | 3 of 49 | 2 of 49 |

The limit of this evidence: we wrote all of these calls, also the ones based on published cases, and they have now been used for tuning. Real recorded scam calls are the next test.

## 7. Risks

- **Phones do not let ordinary apps hear a call.** Version 1 listens through the microphone of a second device, with the call on speaker. A product would need a carrier, a dialler app or a conference number.
- **False alarms cost trust.** The person can always continue, and STOP needs a harmful request, a threat or a demand for secrecy.
- **Privacy.** A call stays in memory for under an hour and is never written to disk. The only thing stored is the push address of a linked family phone. Transcript text goes to Moss, and browser speech recognition may send audio to the browser maker. The consent screen says this before listening starts. In a practice call, the person's answers also go to Moss as the caller, and the page asks for made-up details only.
- **The live call is a demo, not evidence.** The same model plays the caller and judges the call. Section 6 is the evidence.
- **Playbook accuracy.** 29 of 39 playbooks name an official or company source, such as RBI, TRAI, I4C, SEBI, the Home Ministry or the text of the law. The other 10 are general guidance.
- **One copy.** Calls live in one server's memory, so version 1 runs as a single process.

## 8. Plan

| By | Work |
| --- | --- |
| 26 Dec, done | Public demo online, speed measured there |
| 28 Dec | Submit this PRD and the architecture, then act on the feedback |
| 5 Jan | Family alert tested on real phones |
| 11 Jan | Live listening timed with a real microphone in English |
| 16 Jan | Two-minute video, final benchmark, test on real scam recordings if we can get them |
| 18 Jan | Submit, one day before the 19 January deadline |
