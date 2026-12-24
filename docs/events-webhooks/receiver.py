"""Python 3.9+. One destination per process. Use --check for the offline vector."""
import hashlib
import hmac
import json
import os
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock


def sign(key, headers, body):
    prefix = ".".join(headers[name] for name in ("timestamp", "event-id", "delivery-id"))
    return "sha256=" + hmac.new(key.encode("ascii"), (prefix + ".").encode("ascii") + body, hashlib.sha256).hexdigest()


def receiver(key, timeout=0, report=print):
    arrivals = {}

    def tick(now):
        for instance, at in arrivals.items():
            if at is not None and now - at > timeout:
                arrivals[instance] = None
                report("unknown " + instance)

    seen, latest = set(), {}

    def receive(pairs, body, now):
        headers = {}
        for name, value in pairs:
            name = name.lower()
            if name.startswith("x-those-guys-"):
                field = name[len("x-those-guys-"):]
                if field in headers:
                    return "invalid"
                headers[field] = value
        h = headers
        if not all(h.get(k) for k in ("timestamp", "event-id", "delivery-id", "signature", "event")):
            return "invalid"
        if not re.fullmatch(r"[0-9]{1,12}", h["timestamp"]) or abs(now - int(h["timestamp"])) > 300:
            return "invalid"
        if not re.fullmatch(r"dlv_[0-9a-f-]{36}", h["delivery-id"]) or not re.fullmatch(r"evt_[0-9a-f]{32}", h["event-id"]):
            return "invalid"
        if not re.fullmatch(r"sha256=[0-9a-f]{64}", h["signature"]) or not hmac.compare_digest(sign(key, h, body), h["signature"]):
            return "invalid"
        try:
            e = json.loads(body.decode("utf-8"))
            source, seq = e["source"], e["seq"]
            instance = source["instance_id"]
            if (e["version"] != 1 or source["application"] != "those-guys"
                    or not re.fullmatch(r"ins_[0-9a-f]{32}", instance)
                    or type(seq) is not int or seq < 1 or type(e["test"]) is not bool
                    or not isinstance(e["data"], dict) or e["id"] != h["event-id"] or e["event"] != h["event"]):
                return "invalid"
        except (ValueError, KeyError, TypeError, RecursionError):
            return "invalid"
        if e["test"]:
            return "test"
        identity = (instance, e["id"])
        if identity in seen:
            return "duplicate"
        seen.add(identity)
        if e["event"] == "state.snapshot":
            if seq <= latest.get(instance, 0):
                return "stale"
            latest[instance] = seq
            if timeout:
                if instance in arrivals and arrivals[instance] is None:
                    report("recovered " + instance)
                arrivals[instance] = now
        return "accepted"

    receive.tick = tick
    return receive


def check():
    v = json.loads(Path(__file__).with_name("vector.json").read_text())
    notices = []
    receive = receiver(v["key"], 130, notices.append)
    h, b = v["headers"], v["body"].encode()
    now = int(h["X-Those-Guys-Timestamp"])
    pairs = list(h.items())
    assert receiver(v["key"])(pairs, b, now + 300) == "accepted"
    assert receiver("A" * 43)(pairs, b, now) == "invalid"
    assert receive({**h, "X-Those-Guys-Signature": "sha256=" + "0" * 64}.items(), b, now) == "invalid"
    assert receive({**h, "X-Those-Guys-Timestamp": str(now + 1)}.items(), b, now) == "invalid"
    assert receive(pairs, b + b" ", now) == "invalid"
    assert receive(pairs, b, now + 301) == receive(pairs, b, now - 301) == "invalid"
    for name in h:
        assert receive([(k, val) for k, val in pairs if k != name], b, now) == "invalid"
        assert receive(pairs + [(name.lower(), h[name])], b, now) == "invalid"
    assert receive({**h, "X-Those-Guys-Event": "agent.started"}.items(), b, now) == "invalid"
    assert receive(pairs, b, now) == "accepted"
    instance = json.loads(b)["source"]["instance_id"]
    receive.tick(now + 130)
    assert not notices
    receive.tick(now + 131)
    receive.tick(now + 132)
    assert notices == ["unknown " + instance]
    disabled = receiver(v["key"], 0, notices.append)
    assert disabled(pairs, b, now) == "accepted"
    disabled.tick(now + 999)
    for variant, expected in [(dict(), "duplicate"), (dict(test=True, seq=90), "test"),
                              (dict(seq=41), "stale"), (dict(seq=43), "accepted")]:
        e = json.loads(b)
        if variant:
            e.update(variant, id="evt_" + format(variant["seq"], "032x"))
        raw = json.dumps(e, separators=(",", ":")).encode()
        headers = {**h, "X-Those-Guys-Event-Id": e["id"], "X-Those-Guys-Delivery-Id": "dlv_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}
        headers["X-Those-Guys-Signature"] = sign(v["key"], {k[len("X-Those-Guys-"):].lower(): val for k, val in headers.items()}, raw)
        assert receive(headers.items(), raw, now + 140) == expected
        if expected != "accepted":
            assert notices == ["unknown " + instance]
    receive.tick(now + 270)
    assert notices == ["unknown " + instance, "recovered " + instance]
    receive.tick(now + 271)
    assert notices[-1] == "unknown " + instance
    print("Python checks passed")


class Server(ThreadingHTTPServer):
    def __init__(self, address, handler):
        self.state_lock = Lock()
        super().__init__(address, handler)

    def service_actions(self):
        with self.state_lock:
            receive.tick(int(time.time()))


class Handler(BaseHTTPRequestHandler):
    timeout = 10  # StreamRequestHandler sets this before reading the request line.

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError):
            pass  # The client disconnected before the response.

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = self.headers.get_all("Content-Length", [])
        if self.path != "/events" or len(length) != 1 or not re.fullmatch(r"[0-9]{1,5}", length[0]) or int(length[0]) > 8192 or "Transfer-Encoding" in self.headers:
            self.send_error(400)
            return
        body = self.rfile.read(int(length[0]))
        if len(body) != int(length[0]):
            self.send_error(400)
            return
        with self.server.state_lock:
            result = receive(self.headers.items(), body, int(time.time()))
        print(result, flush=True)
        self.send_response(401 if result == "invalid" else 204)
        self.end_headers()


if __name__ == "__main__":
    if "--check" in sys.argv:
        if not __debug__:
            raise SystemExit("Enable assertions for --check")
        check()
    else:
        key = os.environ.get("TG_WEBHOOK_KEY", "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", key):
            raise SystemExit("Set TG_WEBHOOK_KEY to the saved destination key")
        timeout = os.environ.get("TG_SNAPSHOT_TIMEOUT", "0")
        if not re.fullmatch(r"[0-9]{1,8}", timeout):
            raise SystemExit("Use 0 to disable or a whole number of seconds")
        receive = receiver(key, int(timeout), lambda msg: print(msg, flush=True))
        Server(("127.0.0.1", 8787), Handler).serve_forever()
