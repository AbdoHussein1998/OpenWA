"""Header counters for proxy-transport-smoke.cjs in an empty Docker network."""
import json
import signal
import socket
import struct
import time
from collections import Counter

if [name for _, name in socket.if_nameindex()] != ["lo"]:
    raise SystemExit("Requires an isolated loopback-only network")

# SOCK_DGRAM removes the link-layer header. Never store packet contents.
monitor = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, socket.htons(3))
monitor.bind(("lo", 0))
monitor.settimeout(0.1)
counts = Counter()


def observe():
    try:
        packet, address = monitor.recvfrom(40)
    except socket.timeout:
        return False
    if address[2] != socket.PACKET_OUTGOING:
        return True
    version = packet[0] >> 4
    if version == 6:
        counts["ipv6"] += 1
        return True
    if version != 4:
        counts["other"] += 1
        return True
    protocol = packet[9]
    if protocol not in (6, 17):
        counts["other"] += 1
        return True
    offset = (packet[0] & 15) * 4
    if offset != 20 or len(packet) < offset + 4:
        counts["unclassified"] += 1
        return True
    port = struct.unpack_from("!H", packet, offset + 2)[0]
    if port == 53:
        counts["dns"] += 1
    if protocol == 17:
        counts["udp"] += 1
    elif len(packet) < 34:
        counts["unclassified"] += 1
    elif packet[33] & 0x12 == 0x02:  # SYN without ACK
        if port in (18080, 18443):
            source = socket.inet_ntoa(packet[12:16])
            route = {"127.0.0.1": "control", "127.0.0.2": "first", "127.0.0.3": "second"}
            counts[route.get(source, "unknownOrigin")] += 1
        elif port not in (18101, 18102):
            counts["unexpectedTcp"] += 1
    return True


# Calibrate on an empty namespace before the client starts.
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
    probe.sendto(b"", ("127.0.0.1", 53))
with socket.socket(socket.AF_INET6, socket.SOCK_DGRAM) as probe:
    probe.sendto(b"", ("::1", 53))
while observe():
    pass
if not all(counts[key] for key in ("udp", "dns", "ipv6")):
    raise SystemExit("Observer calibration failed")
counts.clear()
finished = False


def finish(*_):
    global finished
    finished = True


signal.signal(signal.SIGUSR1, finish)
print("READY", flush=True)
deadline = time.monotonic() + 120
while not finished:
    if time.monotonic() > deadline:
        raise SystemExit("Timed out waiting for client")
    observe()
while observe():
    pass
# Linux SOL_PACKET / PACKET_STATISTICS reports kernel queue drops.
_, counts["dropped"] = struct.unpack("II", monitor.getsockopt(263, 6, 8))
print(json.dumps(dict(counts), sort_keys=True))
if counts["control"] != 1 or not counts["first"] or not counts["second"]:
    raise SystemExit("Missing route or incorrect direct control count")
if any(value for key, value in counts.items() if key not in ("control", "first", "second")):
    raise SystemExit("Unexpected traffic or packet loss")
