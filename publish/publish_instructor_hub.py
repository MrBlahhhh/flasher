#!/usr/bin/env python3
"""Publish only the two matching, committed Instructor Hub USB images, for bench use.

    python3 publish/publish_instructor_hub.py --notes "Bench use only. ..."
    python3 publish/publish_instructor_hub.py --bench --site /tmp/hub-site --notes "Local test"

The public bench-only release keeps its source revision. --bench remains a local
scratch build as for all publishers. The next-numbered update HTML is a different
release and does not belong in the USB set.
"""
import argparse
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile

import flashsite as fs

SERIES = "instructor-hub"
HUB = "Instructor-Hub-2xESP32"
# chip, flash MB, bootloader offset, OTA slot size, settings offset
TARGETS = {
    "gateway": ("ESP32", 4, 0x1000, 0x1e0000, 0x3d0000),
    "screen": ("ESP32-C6", 16, 0, 0x600000, 0xc10000),
}


def split(image, dest, device, role, version, expected):
    """Reverse firmware/pack.sh. Reject a different layout rather than guessing offsets."""
    chip, mb, boot, slot, nvs = TARGETS[role]
    if (device["chip"], device["flashMB"], device["env"], device["series"]) != (chip, mb, role, SERIES):
        fs.fail(f"unexpected catalog target for {role}")
    data = image.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        fs.fail(f"{image.name} does not match the bench release checksum")
    if data[:boot] != b"\xff" * boot or data[0x9000:0x10000] != b"\xff" * 0x7000:
        fs.fail(f"{role}: expected erased padding, boot selector and PHY region")
    dest.mkdir()
    for filename, chunk in (
        ("bootloader.bin", data[boot:0x8000]),
        ("partitions.bin", data[0x8000:0x9000]),
        ("ota_data_initial.bin", data[0x9000:0xb000]),
        ("firmware.bin", data[0x10000:]),
    ):
        (dest / filename).write_bytes(chunk)
    fs.check_image(dest / "bootloader.bin", chip, app=False)
    desc = fs.check_image(dest / "firmware.bin", chip, app=True)
    if desc != {"project": role, "version": version}:
        fs.fail(f"{role}: wrong firmware description {desc}")
    if fs.read_partitions(dest / "partitions.bin") != {
        "otadata": (1, 0, 0x9000, 0x2000),
        "phy_init": (1, 1, 0xb000, 0x1000),
        "ota_0": (0, 0x10, 0x10000, slot),
        "ota_1": (0, 0x11, 0x10000 + slot, slot),
        "nvs": (1, 2, nvs, 0x10000),
    }:
        fs.fail(f"{role}: unexpected partition layout")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path("~/work/track-intercom"))
    fs.common_args(parser)
    args = parser.parse_args()
    repo = args.repo.expanduser().resolve()
    fw, bench = repo / HUB / "firmware", repo / HUB / "bench"
    version = (fw / "VERSION").read_text().strip()
    if not version.isdecimal() or int(version) < 1 or args.build not in (None, int(version)):
        fs.fail("the site build number must match firmware/VERSION")
    build = int(version)
    images = {role: bench / f"{role}-2xESP32-r{version}.bin" for role in TARGETS}
    sums = bench / "SHA256SUMS.txt"
    checksums = {name: digest for digest, name in
                 (line.split() for line in sums.read_text().splitlines() if line.strip())}
    paths = [str(f.relative_to(repo)) for f in (*images.values(), sums, fw / "VERSION", fw / "check_release.py")]
    commit = fs.source_commit(repo, paths, args.bench)
    if commit:
        fs.git(repo, "ls-files", "--error-unmatch", "--", *paths)
        commit = fs.git(repo, "log", "-1", "--format=%H", "--", *paths[:2])
    catalog = fs.load_catalog()
    site = fs.open_site(args.site, args.bench)
    manifest = fs.load_manifest(site)
    if any(r["series"] == SERIES and r["build"] > build for r in manifest["releases"]):
        fs.fail("a newer hub pair is already published")
    boards = {}
    with tempfile.TemporaryDirectory(prefix="hub-usb-") as tmp:
        # Validate both images and the embedded gateway before replacing either target.
        for role, path in images.items():
            device = catalog["devices"][f"{SERIES}/{role}"]
            split(path, Path(tmp) / role, device, role, version, checksums.get(path.name))
        subprocess.run([sys.executable, fw / "check_release.py", *images.values()], check=True)
        for role in TARGETS:
            key = f"{SERIES}/{role}"
            device = catalog["devices"][key]
            built = Path(tmp) / role
            boards[key], _ = fs.stage_board(
                site, SERIES, build, key, device, built, commit, version=version,
                verified=False, extra={"benchOnly": True},
                otadata_image=built / "ota_data_initial.bin")
    fs.add_release(site, manifest, SERIES, build, boards, args.notes, args.date, args.bench)
    fs.finish(site, catalog, f"Instructor Hub release {version} · bench use only")


if __name__ == "__main__":
    main()
