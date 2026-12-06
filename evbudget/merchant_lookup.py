"""Work out who a payment went to, from the bank's own wording.

Used by the "look up this merchant" dialog. It takes plain transaction fields (not import rows), so any screen
can call it. Nothing is written to the budget.

Answers come from, in order:
1. the budget's own saved purchases (nothing leaves the computer),
2. what the bank sync sent along (its tidier name and merchant type code),
3. OpenStreetMap's place search (Nominatim) and Wikipedia, both free.

Only a cleaned-up business name and town are ever sent online: card, phone and reference numbers and the account
holder's name are removed first (parse_bank_text), and checks, transfers and payments to people are not searched
unless the person types something and presses Search.

Nominatim's usage policy: at most one request a second, a User-Agent that names the app, no bulk or
type-ahead searching, and credit to OpenStreetMap wherever the results are shown.
"""

import html
import json
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from . import VERSION
from .textutil import collapse_ws

USER_AGENT = f"EVBudget/{VERSION} (household budgeting app; one-at-a-time merchant lookup)"
NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
WIKIPEDIA_URL = "https://en.wikipedia.org/w/api.php"
WEB_SEARCH_URL = "https://duckduckgo.com/?q="

TIME_BUDGET = 6.0           # seconds for one lookup's online searching: the server handles one request at a time
REQUEST_TIMEOUT = 4.0
NOMINATIM_GAP = 1.0         # their policy: no more than one request a second
CACHE_SIZE = 100
MAX_CANDIDATES = 3
MAX_QUERY = 120

STATES = frozenset(
    "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK "
    "OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split())

_STOP_WORDS = frozenset("THE AND INC LLC CO COM OF".split())
_TRAILING_NOISE = frozenset("LLC LL INC CORP US USA PURCHASE PURCHASE(S) STORE - & .".split())
# States that are also ordinary words or cut-off words ("DONUTS IN"): trusted only with other signs of a town
_DOUBTFUL_STATES = frozenset("AL CO DE HI IN LA MA ME OK OR PA".split())


@dataclass
class Parsed:
    """What the bank's wording says. kind: merchant, person, check, transfer, atm or fee."""
    name: str = ""
    city: str = ""
    state: str = ""
    kind: str = "merchant"
    notes: List[str] = field(default_factory=list)
    payee: str = ""          # for payments to a person: who, used only to match saved payments


SKIP_REASONS = {
    "person": "This looks like a payment to a person, so EVBudget didn't search for it online.",
    "check": "This is a check, so the bank didn't say who it went to.",
    "transfer": "This looks like a transfer between accounts or a bank entry, not a business.",
    "atm": "This is an ATM visit. The address in the bank text is where the machine is.",
    "fee": "This looks like a fee charged by a bank.",
}


# ---------------------------------------------------------------------------
# Reading the bank's wording
# ---------------------------------------------------------------------------


def _upper(text: str) -> str:
    return html.unescape(text or "").replace("’", "'").replace(",", " ").upper()


def _kind_of(text: str, check_num: str) -> str:
    if (check_num or "").strip() or re.match(r"CHECK(\s*#?\s*\d+)?$", text) or re.match(r"CHECK\s*#", text):
        return "check"
    if re.match(r"(ZELLE|VENMO|CASH ?APP|APPLE CASH)\b|SQC\s*\*", text):
        return "person"
    if (re.search(r"\b(SERVICE CHARGE|INTEREST CHARGE)S?$", text)       # a gym's "club fees" is still a business
            or re.search(r"\b(ATM|TRANSACTION|SERVICE|MONTHLY|OVERDRAFT|LATE|ANNUAL|FOREIGN|MAINTENANCE|WIRE|MEMBERSHIP)\b.*\bFEES?$", text)
            or re.match(r"(MONTHLY SERVICE|OVERDRAFT|FOREIGN TRANSACTION) FEE\b", text)):
        return "fee"
    if re.match(r"(NON-\S+ )?ATM\b", text):
        return "atm"
    if re.match(r"(ONLINE (TRANSFER|PAYMENT|BANKING)|(RECURRING )?TRANSFER\b|MOBILE DEPOSIT|DEPOSIT\b|WIRE\b|WITHDRAWAL\b|ACH TRANSFER|SAVE AS YOU GO)", text):
        return "transfer"
    return "merchant"


_PREFIXES: Sequence[Tuple[str, str]] = (
    (r"(?:PURCHASE(?: INTL| RETURN)?|RECURRING PAYMENT) AUTHORIZED ON \d\d/\d\d\s+", ""),
    (r"(?:POS|DEBIT CARD|CHECK ?CARD|DBT CRD)\b(?:\s+PURCHASE)?(?:\s+\d{4}\b)?(?:\s+\d\d/\d\d\b)?\s*", ""),
    (r"SQ\s*\*\s*", "“SQ *” means the business takes cards through Square, usually a small shop."),
    (r"TST\s*\*\s*", "“TST*” means a restaurant or café that uses the Toast card system."),
    (r"SP\s+(?:\*\s*)?(?=\S)", "“SP” usually means an online shop that runs on Shopify."),
    (r"PY\s*\*\s*", ""),
    (r"PAYPAL\s*\*\s*", "Paid through PayPal."),
    (r"GOOGLE\s*\*\s*", "Billed through Google (an app, game or Google service)."),
    (r"DD\s*\*\s*", "Ordered through DoorDash."),
    (r"WWW\.", ""),
    (r"(?!ATT\b)[A-Z]{2,3}\s*\*\s*(?=\S{3})", ""),                    # other card-system tags: "SPO*", "FSP*", "GLF*"
)

_BRANDS: Sequence[Tuple[str, str, str]] = (
    (r"ATT\s*\*.*", "AT&T", ""),
    (r"(?:AMAZON|AMZN)\s*(?:MKTPL|MKTP|MARKETPLACE)\b.*", "AMAZON", "An Amazon Marketplace order. Your Amazon order history shows what it was."),
    (r"AMAZON\s*DIGIT.*", "AMAZON DIGITAL", "An Amazon digital purchase (video, music, books or apps)."),
    (r"(?:AMAZON\.COM|AMZN\.COM)\b.*", "AMAZON", ""),
    (r"APPLE\.COM/BILL.*", "APPLE", "Billed by Apple (an app, subscription or Apple service)."),
)


def _is_number(word: str, position: int) -> bool:
    """A store number or code rather than part of a name ("76 GAS" and "7-ELEVEN" keep theirs)."""
    digits = sum(c.isdigit() for c in word)
    if digits >= 3:
        return not (position == 0 and re.fullmatch(r"\d{3}", word))
    return word.isdigit() and len(word) >= 2 and position > 0


def _is_reference(word: str) -> bool:
    if re.fullmatch(r"ST-[A-Z0-9]{8,}", word) or re.fullmatch(r"\d{9,}", word):
        return True
    return len(word) >= 10 and sum(c.isdigit() for c in word) >= 4 and any(c.isalpha() for c in word) and "-" not in word


def _drop_names(words: List[str], holders: Set[str]) -> List[str]:
    """Take out the account holder's name: two or more of their name words side by side."""
    out: List[str] = []
    run: List[str] = []
    for w in words + [""]:
        if w and w in holders:
            run.append(w)
            continue
        if len(run) == 1:
            out.extend(run)
        run = []
        if w:
            out.append(w)
    return out


def _paypal_merchant(raw: str, holders: Set[str]) -> Optional[str]:
    """Wells Fargo writes PayPal bank payments as "PAYPAL  PURCHASE  261015 MERCHANT  ACCOUNT HOLDER"."""
    m = re.match(r"\s*PAYPAL\s+(?:INST XFER|PURCHASE|PAYMENT|ECHECK)\s+\d{6}\s+(.*)$", raw)
    if not m:
        return None
    rest = m.group(1).strip()
    columns = [c for c in re.split(r"\s{2,}", rest) if c]
    if len(columns) > 1:
        return columns[0]
    words = rest.split()
    if len(words) >= 3:
        return " ".join(words[:-2])         # the last two are the account holder's name
    return " ".join(w for w in words if w not in holders)


def _split_location(words: List[str], places: Dict[str, str]) -> Tuple[List[str], List[str], bool]:
    """(merchant words, town words, whether the wording clearly shows a town) for wording that ended in a state."""
    for k in (3, 2, 1):                     # "SCHEELS EDEN PRAIRIE EDEN PRAIRIE"
        if len(words) >= 2 * k + 1 and words[-k:] == words[-2 * k:-k]:
            return words[:-k], words[-k:], True
    numbers = [i for i, w in enumerate(words) if _is_number(w, i)]
    if numbers:                             # "CHILIS SHAKOPEE 1792 SHAKOPEE": the town follows the store number
        after = len(words) - numbers[-1] - 1
        if numbers[-1] >= 1 and 1 <= after <= 3:
            return words[:numbers[-1] + 1], words[numbers[-1] + 1:], True
    for k in (3, 2, 1):
        if len(words) > k and " ".join(words[-k:]) in places:
            return words[:-k], words[-k:], True
    return words, [], False                     # no telling where the name ends: keep it all (see map_candidates)


def parse_bank_text(raw: str, check_num: str = "", holders: Iterable[str] = (), places: Optional[Dict[str, str]] = None) -> Parsed:
    """Pull the business name and town out of a bank description, dropping numbers, codes and people's names.

    holders: words of the account holders' names. places: towns already seen in this budget -> their state.
    """
    holders = set(holders)
    places = places or {}
    loose = _upper(raw).strip()                      # column spacing kept for the PayPal layout
    text = collapse_ws(loose)
    parsed = Parsed(kind=_kind_of(text, check_num))
    if parsed.kind == "person":
        m = re.match(r"ZELLE\s+(?:TO|FROM)\s+(.+?)(?:\s+ON\b|\s+REF\b|$)", text)
        parsed.payee = collapse_ws(m.group(1)) if m else ""
        parsed.name = "ZELLE " + parsed.payee if parsed.payee else text.split()[0].rstrip("*")
        return parsed
    if parsed.kind != "merchant":
        parsed.name = {"check": "CHECK", "atm": "ATM", "fee": "FEE", "transfer": "TRANSFER"}[parsed.kind]
        return parsed

    billpay = re.match(r"BILL PAY\s+(.+?)(?=\s+(?:RECURRING|ON-LINE|ONLINE|ON \d)|\s*X{3,}|$)", text)
    if billpay:
        payee = billpay.group(1)
        if set(payee.split()) & holders:             # a bill payment to someone in the family
            parsed.kind, parsed.payee, parsed.name = "person", payee, "BILL PAY " + payee
            return parsed
        text = payee
        parsed.notes.append("A bill payment sent by your bank.")

    paypal = _paypal_merchant(loose, holders)
    if paypal is not None:
        text = collapse_ws(paypal)
        parsed.notes.append("Paid through PayPal.")
    for _ in range(3):                               # wording can stack, e.g. an authorization line, then "SQ *"
        for pattern, note in _PREFIXES:
            m = re.match(pattern, text)
            if m and m.end() < len(text):
                text = text[m.end():]
                if note and note not in parsed.notes:
                    parsed.notes.append(note)
                break
        else:
            break
    for pattern, brand, note in _BRANDS:
        if re.match(pattern, text):
            if note:
                parsed.notes.append(note)
            parsed.name = brand
            return parsed

    # Payment lines end in a reference number and then the account holder's name: drop both
    tail = re.search(r"(?:\b\d{6,}\b|\S*X{3,}\S*|\bST-[A-Z0-9]{8,})(.*)$", text)
    if tail and tail.start() and set(re.findall(r"[A-Z']+", tail.group(1))) & holders:
        text = text[:tail.start()]
    text = re.sub(r"(?<=[A-Z])\?(?=[A-Z])", "'", text)                                     # a mangled apostrophe
    text = re.sub(r"\b(?:CARD\s*\d{4}|ATM ID|REF\s*#|[SP]\d{6,}).*$", " ", text)
    text = re.sub(r"\b\d{3}[-. ]\d{3}[-. ]\d{4}\b|\b\d{3}[-. ]\d{7}\b", " ", text)       # phone numbers
    text = re.sub(r"\b\d\d/\d\d(?:/\d{2,4})?\b", " ", text)                               # dates
    text = re.sub(r"\S*X{3,}\S*", " ", text)                                              # masked numbers
    text = re.sub(r"[*/]", " ", text)
    text = re.sub(r"#\s*(\d+)", r" \1 ", text).replace("#", " ")
    words = text.split()

    state = words[-1] if len(words) >= 2 and words[-1] in STATES else ""
    if state:
        words = words[:-1]
    for i, w in enumerate(words):                    # after a long reference code comes the account holder's name
        if i and _is_reference(w):
            words = words[:i] if not state else words[:i] + words[i + 1:]
            break
    words = _drop_names(words, holders)
    city: List[str] = []
    if state:
        merchant, town, clear = _split_location(words, places)
        if state in _DOUBTFUL_STATES and not clear and state not in places.values():
            if state not in ("IN", "CO"):            # those two are usually "INC" and "COMPANY" cut short
                words = words + [state]
            state = ""
        else:
            words, city = merchant, [w for i, w in enumerate(town) if not _is_number(w, i + 1)]
    words = [w for i, w in enumerate(words) if not _is_number(w, i)]
    while len(words) > 1 and (words[-1] in _TRAILING_NOISE or (words[-1] == "S" and words[-2] == "PURCHASE")):
        words.pop()
    if city:                                         # "HY-VEE F&F SHAKOPEE 55 SHAKOPEE": the town again, before the number
        k = len(city)
        while len(words) > k and words[-k:] == city:
            words = words[:-k]
    else:
        for k in (3, 2, 1):                          # a town this budget knows, at the end of wording with no state
            if len(words) > k and " ".join(words[-k:]) in places:
                city, words = words[-k:], words[:-k]
                state = state or places[" ".join(city)]
                break
    while len(words) > 1 and words[-1] in _TRAILING_NOISE:
        words.pop()
    words = [w for i, w in enumerate(words) if not (i and "." in w and w == words[i - 1])]    # "NETFLIX.COM NETFLIX.COM"
    parsed.name = " ".join(words).strip(" -.&")
    parsed.city = " ".join(city)
    parsed.state = state
    return parsed


def pretty(text: str) -> str:
    """Bank capitals as ordinary writing: "HY-VEE F&F" -> "Hy-Vee F&F"."""
    def one(part: str) -> str:
        if ("&" in part and len(part) <= 4) or (len(part) <= 3 and not re.search(r"[AEIOUY]", part)):
            return part
        if part.startswith("MC") and len(part) > 3:
            return "Mc" + part[2:].capitalize()
        return part.capitalize()

    return " ".join("-".join(one(p) for p in w.split("-")) for w in text.split())


def location_text(city: str, state: str) -> str:
    return " ".join(x for x in (pretty(city), state) if x)


def search_text(parsed: Parsed) -> str:
    """The business name and town as shown in the dialog's search box ("" when there's nothing safe to search)."""
    if parsed.kind != "merchant" or not parsed.name:
        return ""
    where = location_text(parsed.city, parsed.state)
    return pretty(parsed.name) + (", " + where if where else "")


def read_search_text(text: str) -> Tuple[str, str, str]:
    """(name, town, state) from the search box. A comma separates the name from the place."""
    text = re.sub(r"\d{7,}|[^\s,]*X{4,}[^\s,]*", " ", text or "", flags=re.IGNORECASE)    # never send an account number
    name, _, where = collapse_ws(text)[:MAX_QUERY].partition(",")
    words = where.replace(",", " ").split()
    state = words.pop().upper() if words and words[-1].upper() in STATES else ""
    return name.strip(), " ".join(words), state


def holder_words(conn: Any) -> Set[str]:
    """Words of the account holders' names, so they can be kept out of searches: the budget's people, and the
    names banks put at the end of payment lines."""
    words: Set[str] = set()
    for r in conn.execute("SELECT name FROM people"):
        parts = _upper(r[0]).split()
        if len(parts) > 1:
            words.update(parts)
    rows = conn.execute(
        "SELECT DISTINCT raw_name FROM transactions WHERE UPPER(raw_name) LIKE 'VENMO%' OR UPPER(raw_name) LIKE 'PAYPAL %' "
        "OR UPPER(raw_name) LIKE 'ZELLE%' OR UPPER(raw_name) LIKE '% ST-%'")
    for r in rows:
        text = collapse_ws(_upper(r[0]))
        zelle = re.match(r"ZELLE\s+(?:TO|FROM)\s+(.+?)\s+ON\b", text)
        end = re.search(r"(?:\d{6,}|\bST-[A-Z0-9]{8,}|X{4,}\d*)\s+(?:.*\s)?([A-Z][A-Z'-]+)\s+([A-Z][A-Z'-]+)$", text)
        found = (zelle.group(1).split() if zelle else []) + (list(end.groups()) if end and end.group(2) not in STATES else [])
        words.update(w for w in found if len(w) > 1)
    return words


def known_places(raw_names: Iterable[str]) -> Dict[str, str]:
    """Towns that bank wording in this budget clearly names (repeated, or after a store number) -> their state."""
    seen: Dict[str, str] = {}
    for raw in raw_names:
        words = re.sub(r"[#*/]", " ", collapse_ws(_upper(raw))).split()
        if len(words) < 3 or words[-1] not in STATES:
            continue
        body, state = words[:-1], words[-1]
        city: List[str] = []
        for k in (3, 2, 1):
            if len(body) >= 2 * k + 1 and body[-k:] == body[-2 * k:-k]:
                city = body[-k:]
                break
        if not city:
            numbers = [i for i, w in enumerate(body) if _is_number(w, i)]
            if numbers and numbers[-1] >= 1 and 1 <= len(body) - numbers[-1] - 1 <= 2:
                city = body[numbers[-1] + 1:]
        if city and all(re.fullmatch(r"[A-Z][A-Z.'-]+", w) for w in city):
            seen[" ".join(city)] = state
    return seen


# ---------------------------------------------------------------------------
# Comparing names
# ---------------------------------------------------------------------------


def key_words(name: str) -> Tuple[str, ...]:
    """A name reduced for comparing: "Hy-Vee F&F" -> (HYVEE, FF), "CIRCLE K" -> (CIRCLEK,)."""
    text = _upper(name)
    text = re.sub(r"['’&.-]", "", text)
    out: List[str] = []
    for w in re.findall(r"[^\W_]+", text):
        if len(w) == 1 and out:
            out[-1] += w
        elif w not in _STOP_WORDS:
            out.append(w)
    return tuple(out)


def _word_matches(asked: str, found: str) -> bool:
    if asked == found:
        return True
    if len(asked) >= 4 and found.startswith(asked):        # banks cut words short
        return True
    return len(found) >= 4 and asked.startswith(found) and len(found) >= 0.6 * len(asked)


def coverage(asked: Sequence[str], found: Sequence[str]) -> float:
    """How much of the asked-for name appears in the found one, 0 to 1."""
    if not asked or not found:
        return 0.0
    a, f = "".join(asked), "".join(found)
    if a == f or (len(a) >= 5 and f.startswith(a)):
        return 1.0
    hits = 0
    for w in asked:
        if any(_word_matches(w, x) for x in found):
            hits += 1
        elif 2 <= len(w) <= 3 and w in "".join(x[0] for x in found):     # "FF" for "Fast & Fresh"
            hits += 1
    return hits / len(asked)


# ---------------------------------------------------------------------------
# Kind of business -> envelope
# ---------------------------------------------------------------------------

KIND_LABELS = {
    "grocery": "Grocery store", "gas": "Gas station", "restaurant": "Restaurant", "entertainment": "Entertainment",
    "medical": "Medical", "pets": "Pet care", "auto": "Car service", "travel": "Travel", "shopping": "Shop",
    "liquor": "Liquor store", "subscriptions": "Subscription service", "utilities": "Utility company",
    "insurance": "Insurance company",
}

# Words that mark an envelope as the home for a kind of business, matched at the start of a word in its name
_ENVELOPE_WORDS = {
    "grocery": ("grocer",), "gas": ("gas\\b", "fuel"), "restaurant": ("restaurant", "dining", "eating out"),
    "entertainment": ("entertain", "recreation", "fun\\b"), "medical": ("medical", "health", "doctor", "pharmacy"),
    "pets": ("pets?\\b",), "auto": ("auto\\b", "cars?\\b", "vehicle"), "travel": ("travel", "vacation", "trips?\\b"),
    "shopping": ("shopping", "household"), "liquor": ("liquor", "alcohol"), "subscriptions": ("subscription", "streaming"),
    "utilities": ("utilit",), "insurance": ("insurance",),
}


def envelope_for(kind: str, envelopes: Sequence[str]) -> str:
    """The existing envelope for a kind of business, or "" when none clearly fits. Never invents one."""
    fits: List[str] = []
    for word in _ENVELOPE_WORDS.get(kind, ()):
        for name in envelopes:
            low = name.lower()
            if kind != "insurance" and "insurance" in low:
                continue
            if kind == "gas" and "utilit" in low:
                continue
            if re.search(r"\b" + word, low) and name not in fits:
                fits.append(name)
    if kind == "insurance" and len(fits) != 1:
        return ""                                   # car, home, ...: no way to tell which
    return fits[0] if fits else ""


def kind_from_osm(category: str, type_: str) -> str:
    if category == "shop":
        if type_ in ("supermarket", "grocery", "butcher", "greengrocer"):
            return "grocery"
        if type_ in ("bakery", "coffee", "deli", "pastry"):
            return "restaurant"
        if type_ in ("car", "car_repair", "car_parts", "tyres"):
            return "auto"
        if type_ in ("alcohol", "wine", "beverages"):
            return "liquor"
        if type_ == "pet":
            return "pets"
        if type_ == "gas":
            return "gas"
        return "shopping"
    if category == "amenity":
        if type_ == "fuel":
            return "gas"
        if type_ in ("restaurant", "fast_food", "cafe", "bar", "pub", "ice_cream", "food_court", "biergarten"):
            return "restaurant"
        if type_ in ("cinema", "theatre", "nightclub", "casino"):
            return "entertainment"
        if type_ in ("pharmacy", "doctors", "dentist", "clinic", "hospital"):
            return "medical"
        if type_ == "veterinary":
            return "pets"
        if type_ == "car_wash":
            return "auto"
        if type_ == "car_rental":
            return "travel"
        return ""
    if category == "tourism":
        if type_ in ("hotel", "motel", "camp_site", "guest_house", "hostel"):
            return "travel"
        return "entertainment"
    if category == "leisure":
        return "entertainment"
    if category == "healthcare":
        return "medical"
    return ""


_OSM_LABELS = {
    "fuel": "Gas station", "fast_food": "Fast food restaurant", "cafe": "Café", "convenience": "Convenience store",
    "alcohol": "Liquor store", "car_repair": "Car repair shop", "car_wash": "Car wash", "doctors": "Doctor's office",
    "fitness_centre": "Gym", "clothes": "Clothing store", "supermarket": "Supermarket", "doityourself": "Hardware store",
    "variety_store": "Variety store", "department_store": "Department store",
}


def osm_label(category: str, type_: str) -> str:
    if type_ in _OSM_LABELS:
        return _OSM_LABELS[type_]
    words = (type_ if type_ not in ("yes", "") else category).replace("_", " ").strip()
    if not words:
        return "Business"
    label = words[0].upper() + words[1:]
    return label + (" shop" if category == "shop" and type_ not in ("yes", "mall") and "shop" not in words and "store" not in words else "")


# Merchant category codes (the card networks' own list), when the bank sync sends one
_MCC_RANGES: Sequence[Tuple[int, int, str]] = (
    (3000, 3799, "travel"), (4511, 4511, "travel"), (4899, 4899, "subscriptions"), (4900, 4900, "utilities"),
    (5411, 5411, "grocery"), (5422, 5499, "grocery"), (5532, 5533, "auto"), (5541, 5542, "gas"), (5983, 5983, "gas"),
    (5812, 5814, "restaurant"), (5815, 5818, "subscriptions"), (5912, 5912, "medical"), (5921, 5921, "liquor"),
    (5995, 5995, "pets"), (5200, 5399, "shopping"), (5600, 5799, "shopping"), (5940, 5949, "shopping"), (5999, 5999, "shopping"),
    (6300, 6300, "insurance"), (7011, 7011, "travel"), (7512, 7512, "travel"), (7531, 7549, "auto"), (7800, 7999, "entertainment"),
    (742, 742, "pets"), (8011, 8099, "medical"),
)


def kind_from_mcc(mcc: str) -> str:
    try:
        n = int(str(mcc or "").strip())
    except ValueError:
        return ""
    return next((kind for low, high, kind in _MCC_RANGES if low <= n <= high), "")


_TEXT_KINDS: Sequence[Tuple[str, str]] = (
    ("grocery", r"supermarkets?|grocery|grocer"),
    ("gas", r"gas stations?|filling stations?|petroleum|convenience stores?|fuel"),
    ("restaurant", r"restaurants?|fast[- ]food|coffee ?houses?|coffee|cafés?|pizza|bakery|bar and grill|pub chain"),
    ("subscriptions", r"streaming|software|subscription|artificial intelligence"),
    ("utilities", r"utility|electric power|telecommunications?|internet service|mobile network"),
    ("insurance", r"insurance|insurer"),
    ("entertainment", r"cinemas?|movie theat(?:er|re)s?|amusement|video games?|entertainment venue"),
    ("medical", r"pharmacy|pharmacies|drugstores?|health ?care|hospital"),
    ("travel", r"airline|hotels?|car rental"),
    ("shopping", r"retailers?|retail|department stores?|stores?|shops?|marketplace|e-commerce"),
)
_BUSINESS = re.compile(
    r"\b(company|chain|retailer|retail|restaurant|store|brand|service|supermarket|manufacturer|corporation|shop|bank|insurer|"
    r"insurance|airline|platform|app|software|subscription|franchise|cooperative|utility|provider|marketplace|business|"
    r"cinema|theat(?:er|re)|coffee ?house|organization|board|agency)\b")
_NOT_BUSINESS = re.compile(                                            # articles *about* something, not the business itself
    r"\b(episode|film|song|album|television series|tv series|novel|disambiguation|surname|given name|list of|history of|"
    r"unions|unionization|controversy|controversies|criticism|lawsuit|boycott)\b")


def kind_from_text(text: str) -> str:
    low = (text or "").lower()
    return next((kind for kind, pattern in _TEXT_KINDS if re.search(r"\b(?:" + pattern + r")\b", low)), "")


# ---------------------------------------------------------------------------
# The budget's own history
# ---------------------------------------------------------------------------


def _history(conn: Any, parsed: Parsed, txn_id: str, holders: Set[str], envelopes: Sequence[str]) -> Dict[str, Any]:
    """Saved purchases from the same business."""
    empty = {"count": 0, "similar": False, "latest": "", "envelopes": [], "envelope": "", "name": ""}
    mine = key_words(parsed.name)
    if not mine or parsed.kind in ("check", "transfer", "fee") or (parsed.kind == "person" and not parsed.payee):
        return empty
    rows = conn.execute(
        "SELECT txn_id, date, name, raw_name, envelope, txn_kind, check_num FROM transactions "
        "WHERE txn_kind IN ('expense', 'refund')").fetchall()
    places = known_places(r["raw_name"] or "" for r in rows)
    key = mine if parsed.kind == "person" else mine[:2]
    same, similar = [], []
    for r in rows:
        if r["txn_id"] == txn_id:
            continue
        other = parse_bank_text(r["raw_name"] or r["name"] or "", r["check_num"] or "", holders, places)
        if other.kind != parsed.kind:
            continue
        theirs = key_words(other.name)
        if parsed.kind == "atm":
            same.append(r)
        elif (theirs if parsed.kind == "person" else theirs[:2]) == key:
            same.append(r)
        elif (parsed.kind == "merchant" and theirs and theirs[0] == mine[0] and len(mine[0]) >= 4
              and mine[0] not in places):
            similar.append(r)
    found = same or similar
    if not found:
        return empty
    counts = Counter(r["envelope"] for r in found if r["txn_kind"] == "expense" and r["envelope"])
    ranked = counts.most_common(3)
    total = sum(counts.values())
    envelope = ""
    if ranked and ranked[0][0] in envelopes:
        share = ranked[0][1] / total
        if (same and share >= 0.6) or (not same and share >= 0.8 and total >= 3):
            envelope = ranked[0][0]
    names: Counter = Counter()
    for r in same:
        name = collapse_ws(r["name"] or "")
        if name and name.upper() != collapse_ws(html.unescape(r["raw_name"] or "")).upper() and not re.search(r"\d{3}", name):
            names[name] += 1
    best_name = ""
    if names:
        top, n = names.most_common(1)[0]
        if n >= 3 or n * 2 >= len(same):
            best_name = top
    return {
        "count": len(found), "similar": not same, "latest": max(r["date"] for r in found),
        "envelopes": [{"name": n, "count": c} for n, c in ranked], "envelope": envelope, "name": best_name,
    }


# ---------------------------------------------------------------------------
# Online
# ---------------------------------------------------------------------------


class SearchProblem(Exception):
    """A source couldn't be asked; the message says what actually happened."""


def _describe(exc: Exception) -> str:
    if isinstance(exc, urllib.error.HTTPError):
        if exc.code == 429:
            return "it asked EVBudget to slow down. Try again in a minute."
        return f"it answered with error {exc.code} {exc.reason}."
    reason = getattr(exc, "reason", exc)
    if isinstance(reason, ssl.SSLCertVerificationError) or "CERTIFICATE_VERIFY_FAILED" in str(reason):
        hint = (" On a Mac, open the Python folder in Applications and run \"Install Certificates.command\"."
                if sys.platform == "darwin" else " Check the computer's date and time, and any antivirus that inspects secure connections.")
        return "its security certificate couldn't be checked." + hint
    if isinstance(reason, TimeoutError) or "timed out" in str(reason):
        return "it didn't answer in time."
    return f"{reason}. Check the internet connection."


class Searcher:
    """Talks to the two free sources. One is kept per app, so answers are remembered and requests stay spaced out."""

    def __init__(self, opener: Callable[..., Any] = urllib.request.urlopen,
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep):
        self.opener, self.clock, self.sleep = opener, clock, sleep
        self._cache: Dict[str, Any] = {}
        self._last_map: Optional[float] = None

    def _get(self, url: str, deadline: float, spaced: bool = False) -> Any:
        if url in self._cache:
            return self._cache[url]
        if spaced and self._last_map is not None:
            wait = self._last_map + NOMINATIM_GAP - self.clock()
            if wait > 0:
                self.sleep(wait)
        left = deadline - self.clock()
        if left < 0.5:
            raise SearchProblem("there wasn't time to ask. Press Search again.")
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "en"})
        try:
            with self.opener(request, timeout=min(REQUEST_TIMEOUT, left), context=ssl.create_default_context()) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except (OSError, ssl.SSLError) as exc:                      # URLError and HTTPError are OSErrors
            raise SearchProblem(_describe(exc))
        except ValueError:
            raise SearchProblem("its answer couldn't be read.")
        finally:
            if spaced:
                self._last_map = self.clock()
        if len(self._cache) >= CACHE_SIZE:
            self._cache.pop(next(iter(self._cache)))
        self._cache[url] = data
        return data

    def places(self, query: str, state: str, deadline: float) -> List[Dict[str, Any]]:
        params = {"q": query, "format": "jsonv2", "limit": "8", "addressdetails": "1"}
        if state:
            params["countrycodes"] = "us"
        data = self._get(NOMINATIM_URL + "?" + urllib.parse.urlencode(params), deadline, spaced=True)
        return [x for x in data if isinstance(x, dict)] if isinstance(data, list) else []

    def articles(self, query: str, deadline: float) -> List[Dict[str, Any]]:
        params = {"action": "query", "format": "json", "generator": "search", "gsrsearch": query, "gsrlimit": "6", "prop": "description"}
        data = self._get(WIKIPEDIA_URL + "?" + urllib.parse.urlencode(params), deadline)
        pages = ((data.get("query") or {}).get("pages") or {}) if isinstance(data, dict) else {}
        return sorted((p for p in pages.values() if isinstance(p, dict)), key=lambda p: p.get("index", 99))


_NOT_PLACES = frozenset("highway boundary place waterway natural landuse railway route water".split())


def _state_of(address: Dict[str, Any]) -> str:
    code = str(address.get("ISO3166-2-lvl4") or "")
    return code[3:].upper() if code.upper().startswith("US-") else ""


def _town_of(address: Dict[str, Any]) -> str:
    return str(next((address[k] for k in ("city", "town", "village", "hamlet", "municipality") if address.get(k)), ""))


def _town_key(name: str) -> str:
    return "".join("ST" if w == "SAINT" else w for w in key_words(name))


def map_candidates(results: Sequence[Dict[str, Any]], name: str, city: str, state: str) -> List[Dict[str, Any]]:
    asked = key_words(name)
    out = []
    for item in results:
        category, type_ = str(item.get("category") or item.get("class") or ""), str(item.get("type") or "")
        title = str(item.get("name") or "").strip()
        if not title or category in _NOT_PLACES:
            continue
        found = key_words(title)
        address = item.get("address") or {}
        town, its_state = _town_of(address), _state_of(address)
        town_ok = bool(city) and _town_key(town) == _town_key(city)
        wanted = asked
        in_name = key_words(town)
        if not city and in_name and len(asked) > len(in_name) and asked[-len(in_name):] == in_name:
            wanted, town_ok = asked[:-len(in_name)], True      # the bank ran the town into the name
        share = coverage(wanted, found)
        if share < 0.5 and not (wanted and found and _word_matches(wanted[0], found[0])):
            continue
        state_ok = not state or its_state == state
        if share >= 1 and town_ok and state_ok:
            match = "strong"
        elif state_ok and (share >= 1 or (share >= 0.5 and town_ok)):
            match = "possible"
        else:
            match = "weak"
        street = " ".join(str(address.get(k) or "") for k in ("house_number", "road")).strip()
        out.append({
            "name": title, "what": osm_label(category, type_), "kind": kind_from_osm(category, type_),
            "place": ", ".join(x for x in (street, town, its_state or str(address.get("state") or "")) if x),
            "source": "OpenStreetMap", "match": match,
        })
    return out


def article_candidates(pages: Sequence[Dict[str, Any]], name: str, has_town: bool) -> List[Dict[str, Any]]:
    asked = key_words(name)
    out = []
    for page in pages:
        title, about = str(page.get("title") or ""), str(page.get("description") or "")
        low = about.lower()
        if not title or not about or _NOT_BUSINESS.search(low) or _NOT_BUSINESS.search(title.lower()) or not _BUSINESS.search(low):
            continue
        plain = re.sub(r"\s*\(.*?\)", "", title)
        found = key_words(plain)
        if not asked or not found:
            continue
        exact = "".join(asked) == "".join(found)
        if not exact and not (_word_matches(asked[0], found[0]) and coverage(asked, found) >= 0.5):
            continue
        out.append({
            "name": plain, "what": about[0].upper() + about[1:], "kind": kind_from_text(about), "place": "",
            "source": "Wikipedia", "match": ("possible" if has_town else "strong") if exact else
                                            ("possible" if coverage(asked, found) >= 1 else "weak"),
        })
    return out


_RANK = {"strong": 0, "possible": 1, "weak": 2}


def rank(candidates: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Best first, one entry per business, at most MAX_CANDIDATES."""
    out: List[Dict[str, Any]] = []
    seen = set()
    for c in sorted(candidates, key=lambda c: (_RANK[c["match"]], c["source"] != "OpenStreetMap")):
        key = (key_words(c["name"]), c["kind"] or c["what"])
        if key not in seen:
            seen.add(key)
            out.append(c)
    return out[:MAX_CANDIDATES]


def search_online(searcher: Searcher, text: str) -> Dict[str, Any]:
    """Ask both sources about the search box's text. `sent` lists exactly what left the computer."""
    name, city, state = read_search_text(text)
    out: Dict[str, Any] = {"candidates": [], "sent": [], "problems": []}
    if not key_words(name):
        return out
    deadline = searcher.clock() + TIME_BUDGET
    where = " ".join(x for x in (city, state) if x)
    candidates: List[Dict[str, Any]] = []

    words = name.split()
    tries = [name]
    if len(words) > 1:
        shorter = " ".join(words[:2] if len(words) > 2 else words[:1])
        if len(shorter) >= 3:
            tries.append(shorter)
    for attempt in tries:
        query = attempt + (", " + where if where else "")
        try:
            out["sent"].append({"to": "OpenStreetMap", "text": query})
            found = map_candidates(searcher.places(query, state, deadline), name, city, state)
        except SearchProblem as exc:
            out["problems"].append(f"Couldn't search OpenStreetMap: {exc}")
            break
        candidates.extend(found)
        if found:
            break

    try:
        out["sent"].append({"to": "Wikipedia", "text": name})
        candidates.extend(article_candidates(searcher.articles(name, deadline), name, bool(city)))
    except SearchProblem as exc:
        out["problems"].append(f"Couldn't search Wikipedia: {exc}")

    out["candidates"] = rank(candidates)
    return out


# ---------------------------------------------------------------------------
# The whole lookup
# ---------------------------------------------------------------------------


def _bank_name(parsed: Parsed, other_texts: Sequence[str], holders: Set[str]) -> str:
    """Bank sync's tidier version of the same name (its payee comes last), when it plainly is the same business."""
    mine = key_words(parsed.name)
    if parsed.kind != "merchant" or not mine:
        return ""
    for text in reversed(list(other_texts or [])):
        text = collapse_ws(str(text))
        theirs = key_words(text)
        if (theirs and not re.search(r"\d{3}", text) and len(text) <= 60 and _word_matches(mine[0][:6], theirs[0])
                and not (set(theirs) & holders)):
            return text
    return ""


def rule_phrase(parsed: Parsed, raw: str) -> str:
    """Words for a rule to look for: they have to appear in the bank's own text. "" when a rule would be too broad."""
    if parsed.kind == "person":
        hay = collapse_ws(html.unescape(raw or "")).upper()
        words = parsed.name if parsed.name.startswith("BILL PAY") else hay.split(" ON ")[0]
        return words if parsed.payee and words in hay else ""
    if parsed.kind != "merchant":
        return ""
    hay = collapse_ws(html.unescape(raw or "")).upper().replace("’", "'")
    words = parsed.name.split()
    for n in range(len(words), 0, -1):
        phrase = " ".join(words[:n])
        for as_written in (phrase, phrase.replace("'", "?")):
            if len(as_written) >= 4 and as_written in hay:
                return as_written
    return ""


def lookup(conn: Any, txn: Dict[str, Any], envelopes: Sequence[str], query: str = "", online: bool = False,
           searcher: Optional[Searcher] = None) -> Dict[str, Any]:
    """Everything known about who a transaction was with.

    txn: raw_name (needed), and optionally txn_id, name, check_num, other_texts, mcc.
    envelopes: the active envelope names; only these are ever suggested.
    online: also search OpenStreetMap and Wikipedia, for `query` if given (the person's own words), otherwise for
    the cleaned bank text, and then only if it names a business.
    """
    raw = str(txn.get("raw_name") or txn.get("name") or "")
    holders = holder_words(conn)
    places = known_places(r[0] or "" for r in conn.execute("SELECT DISTINCT raw_name FROM transactions"))
    parsed = parse_bank_text(raw, str(txn.get("check_num") or ""), holders, places)
    others = txn.get("other_texts") if isinstance(txn.get("other_texts"), list) else []
    bank_name = _bank_name(parsed, others, holders)

    text = search_text(parsed)
    if bank_name and parsed.kind == "merchant":
        where = location_text(parsed.city, parsed.state)
        text = re.sub(r",", " ", bank_name) + (", " + where if where else "")
    mcc_kind = kind_from_mcc(str(txn.get("mcc") or ""))
    query = collapse_ws(query)[:MAX_QUERY]
    skip = "" if parsed.kind == "merchant" and parsed.name else SKIP_REASONS.get(parsed.kind, "The bank text doesn't name a business.")

    result: Dict[str, Any] = {
        "search_text": query or text, "notes": parsed.notes, "skip_reason": skip,
        "history": _history(conn, parsed, str(txn.get("txn_id") or ""), holders, envelopes),
        "bank_name": bank_name,
        "merchant_type": {"label": KIND_LABELS[mcc_kind], "envelope": envelope_for(mcc_kind, envelopes)} if mcc_kind else None,
        "rule_phrase": rule_phrase(parsed, raw), "envelopes": list(envelopes),
        "searched_online": False, "sent": [], "candidates": [], "confident": False, "problems": [],
    }
    if online and (query or (text and not skip)):
        found = search_online(searcher or Searcher(), query or text)
        for c in found["candidates"]:
            c["envelope"] = envelope_for(c.pop("kind"), envelopes)
        best = found["candidates"]
        result.update(found, searched_online=True,
                      confident=bool(best) and best[0]["match"] == "strong" and (len(best) == 1 or best[1]["match"] != "strong"))
    return result


def web_search_url(text: str) -> str:
    return WEB_SEARCH_URL + urllib.parse.quote_plus(collapse_ws(text)[:MAX_QUERY])
