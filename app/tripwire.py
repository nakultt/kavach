"""Fixed warning signs. They show on a line at once, before Moss has answered,
and they are the only protection left when Moss cannot be used."""

import re

from .calls import WORD

_CODE = r"(?:\b(?:otp|pin|cvv|password)\b|ओटीपी|पिन|सीवीवी|पासवर्ड)"
_RULES = [
    ("arrest threat", r"digital(?:ly)? arrest|arrest warrant|डिजिटल अरेस्ट|वारंट|गिरफ़?्तार"),
    ("secrecy", r"(?:do not|don'?t|mat) (?:tell|inform|batana)|(?:tell|inform) (?:nobody|no one)|kisi ko (?:mat|nahi) bat"
                r"|national secrecy|किसी को (?:मत|नहीं) बता"),
    ("remote access app", r"any ?desk|team ?viewer|quick ?support|rust ?desk|\bapk\b|screen ?shar|shar\w* (?:your |the |me your )?screen"
                          r"|एनीडेस्क|स्क्रीन शेयर"),
    ("code request", rf"\b(?:tell|read|share|give|send)\b.{{0,40}}{_CODE}|{_CODE}.{{0,40}}(?:\b(?:bata|bhej|sollu|cheppa)\w*|बता|भेज)"),
    ("safe account", r"(?:safe|supervision|verification|rbi) account|सरकारी खाते"),
]
_RULES = [(name, re.compile(pattern, re.I)) for name, pattern in _RULES]
# "Never share your OTP" and "OTP kisi ko mat bataiye" are advice, not a request and not a demand for secrecy.
_ADVICE = re.compile(r"(?:\bnever|\bnot|n'?t) (?:ever )?(?:share|tell|give|read|send|ask)\b|\bmat (?:bata|bhej|dij|de|share)|मत (?:बता|भेज|दी)", re.I)
_HAS_CODE = re.compile(_CODE, re.I)
_ERRAND = re.compile(r"\b(?:ride|trip|cab|delivery|parcel|gate) (?:otp|pin|code)\b", re.I)  # normal to give at the door


def find(text: str) -> dict[str, str]:
    """Each warning sign in the text, with the words that gave it away."""
    said = {}
    for name, rule in _RULES:
        if match := rule.search(text):
            rest = WORD.match(text, match.end())  # a rule may stop in the middle of a word
            said[name] = match[0] + (rest[0] if rest else "")
    return {name: said[name] for name in check(text)}


def check(text: str) -> list[str]:
    hits = [name for name, rule in _RULES if rule.search(text)]
    if _HAS_CODE.search(text) and _ADVICE.search(text):
        hits = [name for name in hits if name not in ("code request", "secrecy")]
    if _ERRAND.search(text):
        hits = [name for name in hits if name != "code request"]
    return hits
