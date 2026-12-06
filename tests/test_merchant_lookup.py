"""The "Who is this?" merchant lookup: reading bank text, what is (and isn't) sent online, history and ranking."""

import io
import json
import unittest
import urllib.error
import urllib.parse
from unittest import mock

from helpers import TempAppCase

from evbudget import merchant_lookup as ml
from evbudget import simplefin
from evbudget.http_util import HttpError, Request

ENVELOPES = ["Entertainment", "Gas", "Groceries", "Restaurant", "Shopping", "Utilities", "Insurance: Auto", "Insurance: Home"]
HOLDERS = {"JANE", "SAMPLE"}


def parse(raw, holders=HOLDERS, places=None):
    return ml.parse_bank_text(raw, "", holders, places)


def shown(raw, **kw):
    return ml.search_text(parse(raw, **kw))


def place(name, category, type_, city="Springfield", state="MN", road="", number=""):
    return {"name": name, "category": category, "type": type_,
            "address": {"city": city, "ISO3166-2-lvl4": "US-" + state, "road": road, "house_number": number}}


class FakeSearch:
    """Stands in for OpenStreetMap and Wikipedia, and remembers every request."""

    def __init__(self, places=None, pages=None, fail=None):
        self.places = places or {}          # query -> list of results; "*" answers anything
        self.pages = pages or []
        self.fail = fail
        self.requests = []

    def __call__(self, request, timeout=None, context=None):
        self.requests.append(request)
        url = urllib.parse.urlsplit(request.full_url)
        params = dict(urllib.parse.parse_qsl(url.query))
        if self.fail and self.fail[0] in url.netloc:
            raise self.fail[1]
        if "openstreetmap" in url.netloc:
            body = self.places.get(params["q"], self.places.get("*", []))
        else:
            body = {"query": {"pages": {str(i): dict(p, index=i) for i, p in enumerate(self.pages)}}}
        return io.BytesIO(json.dumps(body).encode("utf-8"))

    def queries(self, host):
        out = []
        for r in self.requests:
            url = urllib.parse.urlsplit(r.full_url)
            if host in url.netloc:
                params = dict(urllib.parse.parse_qsl(url.query))
                out.append(params.get("q") or params.get("gsrsearch"))
        return out


class FakeClock:
    def __init__(self):
        self.now = 100.0
        self.slept = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.slept.append(seconds)
        self.now += seconds


class ReadingBankText(unittest.TestCase):
    def test_name_and_town_without_numbers(self):
        cases = {
            "HY-VEE F&F SPRINGFIELD 55 SPRINGFIELD MN": "Hy-Vee F&F, Springfield MN",
            "SCHEELS EDEN PRAIRIE EDEN PRAIRIE MN": "Scheels, Eden Prairie MN",
            "CHILIS SPRINGFIELD #1792 SPRINGFIELD MN": "Chilis, Springfield MN",
            "CIRCLE K # 2746557 SPRINGFIELD MN": "Circle K, Springfield MN",
            "MCDONALD'S F11694 SPRINGFIELD MN": "McDonald's, Springfield MN",
            "TARGET T-0220": "Target",
            "TARGET MN": "Target, MN",
            "TST* THE BLUE DOOR 612-555-0100 MN": "The Blue Door, MN",
            "KWIK TRIP SPRINGFIELD MN": "Kwik Trip Springfield, MN",      # nothing says where the town starts
            "SQ *DREW'S CONCESSIONS LL": "Drew's Concessions",
            "PURCHASE AUTHORIZED ON 01/25 FLEET FARM CARVER MN S586025 CARD 1234": "Fleet Farm Carver, MN",
            "SPO*TINCITYSALOON": "Tincitysaloon",
            "SQ *GRANDSTAND DONUTS  IN": "Grandstand Donuts",
            "AMAZON MKTPL*2V2CZ0V63": "Amazon",
            "OLD NAVY US 6571": "Old Navy",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(shown(raw), expected)

    def test_a_town_the_budget_knows_is_split_off_without_a_state(self):
        places = ml.known_places(["MCDONALDS 27770 SPRINGFIELD MN"])
        self.assertEqual(places, {"SPRINGFIELD": "MN"})
        self.assertEqual(shown("HY-VEE SPRINGFIELD 1562", places=places), "Hy-Vee, Springfield MN")
        self.assertEqual(shown("FLEET FARM SPRINGFIELD MN", places=places), "Fleet Farm, Springfield MN")

    def test_square_is_explained(self):
        self.assertIn("Square", parse("SQ *JOES COFFEE").notes[0])

    def test_names_and_reference_numbers_never_reach_the_search_box(self):
        for raw in (
            "PAYPAL           PURCHASE   261015 MICROSOFT       JANE SAMPLE",
            "PAYPAL PURCHASE 261015 MICROSOFT JANE SAMPLE",
            "CITY PUBLIC  PURCHASE S        ST-U9D8C5Y4H7Y4 JANE SAMPLE",
            "Driver Services eServices XXX7576 SAMPLE JANE LEE",
            "Driver Services  eServices         5403288         SAMPLE JANE LEE",
        ):
            with self.subTest(raw=raw):
                text = shown(raw).upper()
                self.assertTrue(text)
                self.assertNotIn("SAMPLE", text)
                self.assertNotIn("JANE", text)
                self.assertNotRegex(text, r"\d{3}")

    def test_payments_checks_and_bank_entries_are_not_businesses(self):
        cases = {
            "ZELLE TO SAMPLE JANE ON 10/15 REF # ABC123 RENT": "person",
            "VENMO PAYMENT 261018 1053828149076 JANE SAMPLE": "person",
            "BILL PAY JANE SAMPLE ON-LINE No Account Number ON 01-05": "person",
            "CHECK": "check",
            "ATM WITHDRAWAL AUTHORIZED ON 11/21 380 Main Rd Springfield MN": "atm",
            "NON-WF ATM WITHDRAWAL AUTHORIZED ON 11/21 12 Main Rd": "atm",
            "NON-WELLS FARGO ATM TRANSACTION FEE": "fee",
            "ONLINE TRANSFER TO SAMPLE J CHECKING XXXXXX8816": "transfer",
        }
        for raw, kind in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(parse(raw).kind, kind)
                self.assertEqual(shown(raw), "")

    def test_a_business_that_charges_fees_is_still_searched(self):
        self.assertEqual(parse("NORTHWIND FITNESS CLUB FEES").kind, "merchant")
        self.assertEqual(parse("ANNUAL MEMBERSHIP FEE").kind, "fee")

    def test_a_bill_payment_to_a_business_is_searchable(self):
        raw = "BILL PAY CENTERPOINT ENER   RECURRING xxxx017-7 ON 10-05"
        self.assertEqual(shown(raw), "Centerpoint Ener")
        self.assertEqual(ml.rule_phrase(parse(raw), raw), "CENTERPOINT ENER")

    def test_rule_words_come_from_the_bank_text(self):
        for raw, phrase in (
            ("HY-VEE F&F SPRINGFIELD 55 SPRINGFIELD MN", "HY-VEE F&F"),
            ("WWW.BUFFAL* STURGISBUF STURGIS SD", "BUFFAL"),
            ("SQ *BITTNER?S BAKERY", "BITTNER?S BAKERY"),
            ("ZELLE TO  LEE EXAMPLE ON 09/10 REF # ABC TIRE", "ZELLE TO LEE EXAMPLE"),
            ("VENMO PAYMENT 261018", ""),
            ("CHECK", ""),
        ):
            with self.subTest(raw=raw):
                self.assertEqual(ml.rule_phrase(parse(raw), raw), phrase)

    def test_the_search_box_drops_account_numbers(self):
        self.assertEqual(ml.read_search_text("Joe's 123456789 XXXX1234, Eden Prairie mn"), ("Joe's", "Eden Prairie", "MN"))


class Envelopes(unittest.TestCase):
    def test_only_existing_envelopes_that_clearly_fit(self):
        self.assertEqual(ml.envelope_for("gas", ENVELOPES), "Gas")
        self.assertEqual(ml.envelope_for("grocery", ENVELOPES), "Groceries")
        self.assertEqual(ml.envelope_for("utilities", ENVELOPES), "Utilities")
        self.assertEqual(ml.envelope_for("auto", ENVELOPES), "")           # not the car insurance envelope
        self.assertEqual(ml.envelope_for("insurance", ENVELOPES), "")      # two of them: no way to tell
        self.assertEqual(ml.envelope_for("medical", ENVELOPES), "")
        self.assertEqual(ml.envelope_for("", ENVELOPES), "")
        self.assertEqual(ml.envelope_for("auto", ["Credit card", "Car"]), "Car")

    def test_card_network_codes(self):
        self.assertEqual(ml.kind_from_mcc("5541"), "gas")
        self.assertEqual(ml.kind_from_mcc("5814"), "restaurant")
        self.assertEqual(ml.kind_from_mcc(""), "")
        self.assertEqual(ml.kind_from_mcc("abc"), "")


class Online(unittest.TestCase):
    def search(self, fake, text):
        clock = FakeClock()
        return ml.search_online(ml.Searcher(fake, clock, clock.sleep), text), clock

    def test_name_and_town_match_is_strong(self):
        fake = FakeSearch({"*": [place("Hy-Vee Fast & Fresh", "amenity", "fuel", road="Main St", number="12")]})
        found, _ = self.search(fake, "Hy-Vee F&F, Springfield MN")
        best = found["candidates"][0]
        self.assertEqual((best["match"], best["what"], best["kind"]), ("strong", "Gas station", "gas"))
        self.assertEqual(best["place"], "12 Main St, Springfield, MN")
        self.assertEqual(fake.queries("openstreetmap"), ["Hy-Vee F&F, Springfield MN"])
        self.assertEqual(fake.queries("wikipedia"), ["Hy-Vee F&F"])

    def test_a_town_run_into_the_name_still_counts(self):
        fake = FakeSearch({"*": [place("Kwik Trip", "shop", "convenience")]})
        found, _ = self.search(fake, "Kwik Trip Springfield, MN")
        self.assertEqual(found["candidates"][0]["match"], "strong")

    def test_requests_name_the_app_and_nothing_personal(self):
        fake = FakeSearch()
        self.search(fake, "Blue Door")
        for r in fake.requests:
            self.assertTrue(r.get_header("User-agent").startswith("EVBudget/"))
            self.assertNotIn("@", r.get_header("User-agent"))

    def test_a_shorter_name_is_tried_once_and_spaced_a_second_apart(self):
        fake = FakeSearch({"Blue Door, MN": [place("Blue Door Pub", "amenity", "pub")]})
        found, clock = self.search(fake, "Blue Door Zzz, MN")
        self.assertEqual(fake.queries("openstreetmap"), ["Blue Door Zzz, MN", "Blue Door, MN"])
        self.assertAlmostEqual(sum(clock.slept), 1.0)
        self.assertEqual([x["text"] for x in found["sent"]], ["Blue Door Zzz, MN", "Blue Door, MN", "Blue Door Zzz"])

    def test_vague_answers_are_ranked_and_limited(self):
        fake = FakeSearch({"*": [
            place("Blue Door Boutique", "shop", "clothes", city="Elsewhere", state="WI"),
            place("Blue Door Pub", "amenity", "pub", city="Alpha"),
            place("Blue Door Coffee", "amenity", "cafe", city="Beta"),
            place("Blue Door Books", "shop", "books", city="Gamma"),
            place("Blue Door Road", "highway", "residential"),
            place("Red Window", "shop", "books"),
        ]})
        found, _ = self.search(fake, "Blue Door, MN")
        names = [c["name"] for c in found["candidates"]]
        self.assertEqual(len(names), ml.MAX_CANDIDATES)
        self.assertNotIn("Blue Door Road", names)           # a street isn't a business
        self.assertNotIn("Red Window", names)
        self.assertNotIn("strong", [c["match"] for c in found["candidates"]])
        self.assertEqual(names[0], "Blue Door Pub")

    def test_wikipedia_keeps_only_businesses_with_that_name(self):
        fake = FakeSearch(pages=[
            {"title": "Spotify", "description": "Swedish audio streaming service"},
            {"title": "Spotify (song)", "description": "Song by someone"},
            {"title": "Daniel Ek", "description": "Swedish business executive and company founder"},
            {"title": "Spotify unions", "description": "Unionization efforts at the streaming company"},
        ])
        found, _ = self.search(fake, "Spotify")
        self.assertEqual([c["name"] for c in found["candidates"]], ["Spotify"])
        self.assertEqual((found["candidates"][0]["match"], found["candidates"][0]["kind"]), ("strong", "subscriptions"))

    def test_a_source_that_fails_says_what_happened(self):
        fake = FakeSearch(pages=[{"title": "Spotify", "description": "Audio streaming service"}],
                          fail=("openstreetmap", urllib.error.URLError("no route to host")))
        found, _ = self.search(fake, "Spotify")
        self.assertEqual(len(found["candidates"]), 1)
        self.assertIn("OpenStreetMap", found["problems"][0])
        self.assertIn("no route to host", found["problems"][0])

    def test_slow_down_answer(self):
        err = urllib.error.HTTPError("u", 429, "Too Many Requests", {}, None)
        found, _ = self.search(FakeSearch(fail=("openstreetmap", err)), "Spotify")
        self.assertIn("slow down", found["problems"][0])

    def test_answers_are_remembered(self):
        fake = FakeSearch({"*": [place("Spotify", "office", "company")]})
        searcher = ml.Searcher(fake, FakeClock(), lambda s: None)
        ml.search_online(searcher, "Spotify")
        ml.search_online(searcher, "Spotify")
        self.assertEqual(len(fake.requests), 2)


class Route(TempAppCase):
    def setUp(self):
        super().setUp()
        self.fake = FakeSearch({"*": [place("Hy-Vee Fast & Fresh", "amenity", "fuel")]})
        clock = FakeClock()
        self.app.merchant_search = ml.Searcher(self.fake, clock, clock.sleep)

    def ask(self, raw, online=False, query="", **txn):
        return self.call(self.app.merchant_info, {"txn": dict(raw_name=raw, **txn), "online": online, "query": query})

    def saved(self, raw, envelope, name=None, date="2026-05-01"):
        return self.add_txn(raw_name=raw, name=name or raw, envelope=envelope, date=date)

    def history(self):
        for i in range(3):
            self.saved(f"HY-VEE F&F SPRINGFIELD 556{i}", "Gas", date=f"2026-05-0{i + 1}")
        for i in range(5):
            self.saved(f"HY-VEE SPRINGFIELD 15{i}2 SPRINGFIELD MN", "Groceries", name="Hy-Vee")

    def test_history_answers_first_and_sends_nothing(self):
        self.history()
        out = self.ask("HY-VEE F&F SPRINGFIELD 55 SPRINGFIELD MN")
        h = out["history"]
        self.assertEqual((h["count"], h["similar"], h["envelope"], h["latest"]), (3, False, "Gas", "2026-05-03"))
        self.assertEqual(out["search_text"], "Hy-Vee F&F, Springfield MN")
        self.assertIn("Gas", out["envelopes"])
        self.assertFalse(out["searched_online"])
        self.assertEqual(self.fake.requests, [])

    def test_history_keeps_what_you_call_it(self):
        self.history()
        h = self.ask("HY-VEE SPRINGFIELD 1599 SPRINGFIELD MN")["history"]
        self.assertEqual((h["count"], h["envelope"], h["name"]), (5, "Groceries", "Hy-Vee"))

    def test_the_transaction_itself_is_not_its_own_history(self):
        tid = self.saved("JOES DINER", "Restaurant")
        self.assertEqual(self.ask("JOES DINER", txn_id=tid)["history"]["count"], 0)

    def test_a_similar_name_is_called_similar_and_needs_more_to_suggest(self):
        self.saved("NORTHWIND TRADERS", "Shopping")
        h = self.ask("NORTHWIND OUTFITTERS")["history"]
        self.assertEqual((h["count"], h["similar"], h["envelope"]), (1, True, ""))

    def test_online_search_suggests_an_existing_envelope(self):
        out = self.ask("HY-VEE F&F SPRINGFIELD 55 SPRINGFIELD MN", online=True)
        self.assertTrue(out["searched_online"] and out["confident"])
        self.assertEqual(out["candidates"][0]["envelope"], "Gas")
        self.assertEqual(out["rule_phrase"], "HY-VEE F&F")

    def test_payments_to_people_are_not_searched_unless_asked(self):
        raw = "ZELLE TO SAMPLE JANE ON 10/15 REF # ABC123 RENT"
        out = self.ask(raw, online=True)
        self.assertFalse(out["searched_online"])
        self.assertTrue(out["skip_reason"])
        self.assertEqual(self.fake.requests, [])
        out = self.ask(raw, online=True, query="Hy-Vee")
        self.assertTrue(out["searched_online"])
        self.assertEqual(self.fake.queries("openstreetmap"), ["Hy-Vee"])

    def test_holder_names_learned_from_payment_lines_are_not_sent(self):
        self.saved("VENMO PAYMENT 261018 1053828149076 JANE SAMPLE", "Shopping")
        self.ask("NORTHWIND SAMPLE JANE", online=True)
        sent = " ".join(self.fake.queries("openstreetmap") + self.fake.queries("wikipedia")).upper()
        self.assertIn("NORTHWIND", sent)
        self.assertNotIn("SAMPLE", sent)

    def test_banks_tidier_name_and_card_code_are_used(self):
        out = self.ask("NORTHWIN TRD 0042", other_texts=["Northwind Traders"], mcc="5411")
        self.assertEqual(out["bank_name"], "Northwind Traders")
        self.assertEqual(out["search_text"], "Northwind Traders")
        self.assertEqual(out["merchant_type"], {"label": "Grocery store", "envelope": "Groceries"})

    def test_bad_requests_are_refused(self):
        with self.assertRaises(HttpError):
            self.call(self.app.merchant_info, {"txn": {}})
        plain = Request("POST", "/test", {}, {"Content-Type": "text/plain"}, b'{"txn": {"raw_name": "X"}}')
        with self.assertRaises(HttpError):
            self.app.merchant_info(plain)

    def test_search_the_web_only_ever_opens_a_search(self):
        with mock.patch("evbudget.api.webbrowser.open") as opened:
            self.call(self.app.web_search, {"query": "http://evil.example/ & more"})
        url = opened.call_args[0][0]
        self.assertTrue(url.startswith(ml.WEB_SEARCH_URL))
        self.assertNotIn(" ", url)
        self.assertNotIn("&", url[len(ml.WEB_SEARCH_URL):])
        with self.assertRaises(HttpError):
            self.call(self.app.web_search, {"query": "  "})

    def test_routes_exist(self):
        router = self.app.build_router()
        self.assertIsNotNone(router.find("POST", "/api/merchant-lookup"))
        self.assertIsNotNone(router.find("POST", "/api/web-search"))
        self.assertIsNone(router.find("POST", "/api/import/vendor-lookup"))


class BankSyncCode(unittest.TestCase):
    def test_the_card_network_code_is_kept(self):
        data = {"accounts": [{"id": "A", "conn_id": "C", "transactions": [
            {"id": "1", "posted": 1760000000, "amount": "-5.00", "description": "SHOP", "mcc": "5411"},
            {"id": "2", "posted": 1760000000, "amount": "-6.00", "description": "SHOP"},
        ]}]}
        mapping = {simplefin.account_key(data["accounts"][0]): {"name": "Card", "account_type": simplefin.BANK}}
        rows, _ = simplefin.to_rows(data, "bridge.example", mapping)
        self.assertEqual([r["mcc"] for r in rows], ["5411", ""])


if __name__ == "__main__":
    unittest.main()
