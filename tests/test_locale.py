import json
import re
from html.parser import HTMLParser

from fastapi import Request

import app


def hint(address, **headers):
    request = Request({"type": "http", "client": (address, 80),
                       "headers": [(k.encode(), v.encode()) for k, v in headers.items()]})
    return app.language_hint(request)


def test_country_hint_has_priority_and_unknown_country_uses_network():
    assert hint("8.8.8.8", **{"cf-ipcountry": "ir"}) == "fa"
    assert hint("2.144.0.1", **{"x-country-code": "GB"}) == "en"
    assert hint("127.0.0.1", **{"cf-ipcountry": "XX", "x-tynx-visitor": "2.144.0.1"}) == "fa"


def test_networks_and_unknown_addresses():
    assert hint("2.144.0.1") == hint("::ffff:2.144.0.1") == "fa"
    assert hint("2001:790::1") == "fa"
    assert hint("8.8.8.8") == hint("2606:4700:4700::1111") == "en"
    assert hint("127.0.0.1") is hint("::1") is hint("unknown") is None
    assert list(app.IR_NETWORKS) == sorted(app.IR_NETWORKS, key=lambda n: (n.version, int(n.network_address)))


class TemplateStrings(HTMLParser):
    def __init__(self):
        super().__init__()
        self.copy = set()
        self.tag = None

    def handle_starttag(self, tag, attrs):
        self.tag = tag
        for key, value in attrs:
            if key in {"aria-label", "alt", "placeholder", "title"}:
                self.copy.add(value)
            if tag == "meta" and dict(attrs).get("name") == "description" and key == "content":
                self.copy.add(value)

    def handle_data(self, data):
        if self.tag not in {"script", "kbd"}:
            self.copy.add(data.strip())


def test_persian_catalog_covers_templates_and_explicit_messages():
    static = app.BASE / "static"
    source = (static / "fa.js").read_text()
    translations = json.loads(source[source.index("{"):].rstrip(";\n"))
    copy = TemplateStrings()
    for template in (app.BASE / "templates").glob("*.html"):
        copy.feed(template.read_text().replace("{{SITE_NAME}}", "{site}"))
    unchanged = {"{site}", "{{WORDMARK}}", "{{COOKIE_NOTICE}}", "{{POLICY_VERSION}}", "G",
                 "Playfair Display", "DM Sans", "Under the blue hour"}
    messages = {s for s in copy.copy if re.search("[a-zA-Z]", s)} - unchanged
    for script in static.glob("*.js"):
        messages.update(re.findall(r'\btr\("([^"]+)"', script.read_text()))
    assert not messages.difference(translations)
    assert all(translations.values())
