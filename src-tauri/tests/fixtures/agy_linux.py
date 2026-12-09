#!/usr/bin/python3
"""Synthetic CLI for the switcher test's private D-Bus session."""
import json
import os
import shlex
import sys
from pathlib import Path

import gi
gi.require_version("Secret", "1")
from gi.repository import Secret

root = Path(os.environ["SWITCHER_PARITY_HOME"])
assert root == Path.home() and (root / "private-session").is_file()
schema = Secret.Schema.new("local.switcher.parity", Secret.SchemaFlags.DONT_MATCH_NAME, {
    "service": Secret.SchemaAttributeType.STRING, "username": Secret.SchemaAttributeType.STRING})
attrs = {"service": "gemini", "username": "antigravity"}
if sys.argv[1] == "seed":
    assert sys.argv[2] in ("first", "second")
    assert Secret.password_store_sync(schema, attrs, Secret.COLLECTION_DEFAULT, "Parity fixture", sys.argv[2], None)
    sys.exit(0)
account = Secret.password_lookup_sync(schema, attrs, None)
assert account in ("first", "second")
if sys.argv[1:] == ["usage", "--json"]:
    percent = 0 if (root / "exhausted").exists() and account == "first" else 65
    rows = [f"{group}\t{window} Remaining\t{percent}%\t" for group in ("Gemini Models", "Claude and GPT models")
            for window in ("Weekly Limit", "Five Hour Limit")]
    print(json.dumps({"status": "SUCCESS", "response": "\n".join(rows)}))
else:
    assert sys.argv[1] == "--settings"
    callback = shlex.split(json.loads(sys.argv[2])["statusLine"]["command"])
    assert callback[1] == "--agy-account-probe"
    # The test binary has libtest's entry point. Supply the callback's email file.
    Path(callback[2]).write_text(account + "@example.test")
