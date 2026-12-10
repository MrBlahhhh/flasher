#!/usr/bin/env python3
"""Check the flasher site: every file releases.json names is there with its size, md5 and
sha256, every device is in devices.json, and no image is left over. With --twins, also check
every Bluetooth update the way a board will: the image's appended SHA-256 is the imageDigest, and
the signature verifies against src/ota_key.h (needs the `cryptography` package).

    python3 publish/check_site.py
    python3 publish/check_site.py --site ~/work/flasher-pages --twins ~/work/esp32-shift-light-twins
"""
import argparse
import base64
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402


def check_ota(site, twins):
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    key = serialization.load_pem_public_key(fs.firmware_public_key(twins).encode())
    problems = checked = 0
    for release in fs.load_manifest(site)["releases"]:
        for device, entry in release["boards"].items():
            ota = entry.get("ota")
            if not ota:
                continue
            image = (site / ota["path"]).read_bytes()
            issues = []
            if hashlib.sha256(image[:-32]).digest() != image[-32:] or image[-32:].hex() != ota["imageDigest"]:
                issues.append("imageDigest isn't the image's appended SHA-256")
            try:
                key.verify(base64.b64decode(ota["signature"]), image, ec.ECDSA(hashes.SHA256()))
            except InvalidSignature:
                issues.append("signature doesn't verify against src/ota_key.h")
            checked += 1
            where = f"{release['series']} build {release['build']} {device}"
            print(f"{where}: " + ("; ".join(issues) if issues else f"signed ok, image {ota['imageDigest'][:12]}"))
            problems += bool(issues)
    print(f"{checked} signed images checked, {problems} with problems")
    return problems


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--site", type=Path, default=fs.DEFAULT_SITE)
    ap.add_argument("--twins", type=Path, help="esp32-shift-light-twins checkout, for the OTA public key")
    args = ap.parse_args()
    site = args.site.expanduser().resolve()
    catalog = json.loads((site / "devices.json").read_text()) if (site / "devices.json").exists() else fs.load_catalog()
    problems = fs.verify(site, catalog)
    for line in problems:
        print(f"  {line}")
    bad = len(problems)
    if args.twins:
        bad += check_ota(site, args.twins.expanduser())
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
