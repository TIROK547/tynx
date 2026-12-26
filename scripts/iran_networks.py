"""Generate language hint data from RIPE NCC's delegated statistics.

curl -fsSL https://ftp.ripe.net/ripe/stats/delegated-ripencc-latest | python scripts/iran_networks.py
"""
import ipaddress
import sys
from pathlib import Path


def networks(lines):
    header = next(lines).split("|")
    blocks = {"ipv4": [], "ipv6": []}
    count = 0
    for line in lines:
        _, country, kind, start, size, *_ = line.split("|")
        if country == "*":
            continue
        count += 1
        if country != "IR" or kind not in blocks:
            continue
        if kind == "ipv4":
            address = ipaddress.IPv4Address(start)
            blocks[kind].extend(ipaddress.summarize_address_range(address, address + int(size) - 1))
        else:
            blocks[kind].append(ipaddress.IPv6Network((start, int(size))))
    if count != int(header[3]) or not all(blocks.values()):
        raise ValueError("Incomplete RIPE allocation list")
    yield f"# RIPE NCC delegated statistics {header[5]}, IR. Refresh with scripts/iran_networks.py"
    for group in blocks.values():
        for network in ipaddress.collapse_addresses(group):
            yield str(network)


if __name__ == "__main__":
    output = Path(__file__).resolve().parents[1] / "services/backend/iran-networks.txt"
    output.write_text("\n".join(networks(sys.stdin)) + "\n")
