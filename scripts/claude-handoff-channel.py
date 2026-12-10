"""Local Linux Claude Code channel for Account Switcher quota warnings."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import uuid


def registered_session():
    """Use the nearest live Claude ancestor with a matching process lifetime."""
    config = Path(os.environ.get("CLAUDE_CONFIG_DIR", Path.home() / ".claude"))
    pid = os.getppid()
    while pid > 1:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        registration = config / "sessions" / f"{pid}.json"
        if registration.is_file():
            entry = json.loads(registration.read_text())
            if entry.get("pid") == pid and str(entry.get("procStart")) == fields[19]:
                return str(uuid.UUID(entry["sessionId"]))
            return None
        pid = int(fields[1])
    return None


output_lock = threading.Lock()


def send(**message):
    with output_lock:
        print(json.dumps({"jsonrpc": "2.0", **message}), flush=True)


def listen(root, session):
    name = hashlib.sha256(session.encode()).hexdigest()[:32]
    endpoint = root / (name + ".sock")
    with (root / (name + ".lock")).open("a") as lock, socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as listener:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        endpoint.unlink(missing_ok=True)
        listener.bind(str(endpoint))
        listener.settimeout(2)
        try:
            while registered_session() == session:
                try:
                    packet = json.loads(listener.recv(1024))
                except socket.timeout:
                    continue
                if (packet.get("window") in ("5h", "7d")
                        and re.fullmatch("[0-9a-f]{64}", packet.get("event_id", ""))
                        and time.time() < packet["expires"] and registered_session() == session):
                    send(method="notifications/claude/channel", params={
                        "content": f"The {packet['window']} Claude quota window is at least 90% used. Another saved login has quota. Finish your current step and leave a brief checkpoint for the upcoming account switch.",
                        "meta": {"event_id": packet["event_id"]},
                    })
        finally:
            endpoint.unlink(missing_ok=True)


def watch():
    root = Path.home() / ".codex-switcher" / "claude-channel"
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    while True:
        try:
            session = registered_session()
            if session:
                listen(root, session)
        except (OSError, ValueError, KeyError, TypeError):
            pass
        time.sleep(2)


def main():
    started = False
    for line in sys.stdin:
        request = json.loads(line)
        method = request.get("method")
        if method == "initialize":
            send(id=request["id"], result={"protocolVersion": "2025-11-25",
                 "serverInfo": {"name": "account_handoff", "version": "1.0"},
                 "capabilities": {"experimental": {"claude/channel": {}}}})
        elif method == "notifications/initialized" and not started:
            started = True
            threading.Thread(target=watch, daemon=True).start()
        elif method == "ping":
            send(id=request["id"], result={})
        elif "id" in request:
            send(id=request["id"], error={"code": -32601, "message": "Method not found"})


def install():
    root = Path.home() / ".codex-switcher"
    root.mkdir(mode=0o700, exist_ok=True)
    script = root / "claude-handoff-channel.py"
    config = root / "claude-handoff.json"
    for dest in (script, config):
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as staged:
            if dest == script:
                with Path(__file__).open("rb") as source:
                    shutil.copyfileobj(source, staged)
            else:
                staged.write(json.dumps({"mcpServers": {"account_handoff": {
                    "command": sys.executable, "args": [str(script)]}}}).encode())
        os.replace(staged.name, dest)
    print(f"Installed {config}")


if __name__ == "__main__":
    if sys.argv[1:] == ["--install"]:
        install()
    else:
        main()
