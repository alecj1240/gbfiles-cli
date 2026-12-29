"""Give someone a file, or ask them for one. For scripts and agents.

    python handoff.py send report.pdf
    python handoff.py ask "Your signed contract"
"""

import os
import sys
import time
from pathlib import Path

import requests

API = os.environ.get("GBFILES_API_URL", "https://gbfiles.com")
session = requests.Session()


def call(method, path, **options):
    res = session.request(method, API + path, timeout=300, **options)
    if not res.ok:
        # The message says what went wrong and how to fix it.
        sys.exit(res.json()["message"])
    return res


def send(path):
    """Store a file for a week, and print a link anyone can open."""
    path = Path(path)
    with path.open("rb") as f:
        file = call("POST", "/v1/files", params={"filename": path.name, "expires_in": "7d"}, data=f).json()
    print(file["url"])


def ask(title):
    """Print a link where someone can add files, then save the first ones to arrive."""
    inbox = call("POST", "/v1/inboxes", json={"title": title}).json()
    print(f"Send them this link: {inbox['url']}")

    while not inbox["files"]:
        if inbox["status"] != "open":
            sys.exit("The link expired before anything arrived.")
        time.sleep(10)
        inbox = call("GET", f"/v1/inboxes/{inbox['id']}").json()

    for file in inbox["files"]:
        # The name comes from whoever sent it, so keep only the last part, and never overwrite.
        saved = Path(f"{file['id'][-6:]}-{Path(file['name']).name}")
        saved.write_bytes(call("GET", f"/v1/files/{file['id']}/content").content)
        print(f"Saved {saved}")


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("send", "ask"):
        sys.exit(__doc__)
    if "GBFILES_API_KEY" not in os.environ:
        sys.exit("Set GBFILES_API_KEY to a key from https://gbfiles.com/dashboard/keys")
    session.headers["Authorization"] = f"Bearer {os.environ['GBFILES_API_KEY']}"
    {"send": send, "ask": ask}[sys.argv[1]](sys.argv[2])
