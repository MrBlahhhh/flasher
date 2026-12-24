#!/usr/bin/env python3
"""Publish a Student IMSA Adaptor build to the flasher.

Takes the release that firmware/package.sh built, signed and wrote to firmware/release in
student-imsa-adaptor (private): the set of images for USB, and the signed app a phone or the base
installs over Wi-Fi. They're the same app, so the page offers its Update file as the phone's
download. Nothing is built or signed here, and the signing key isn't needed.

    python3 publish/publish_student_imsa.py --notes "What changed, one line"
    python3 publish/publish_student_imsa.py --verified --notes "..."    once it has run on a real adaptor

It refuses uncommitted firmware changes and a release older than the firmware's source, checks
the release's SHA256SUMS and the app's signature against update-public-key.bin (adaptors refuse
anything else over Wi-Fi), adds a student-imsa build, prunes to the newest one and verifies the
site. Then commit and push the site.
"""
import argparse
import hashlib
import sys
import tempfile
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402

DEVICE = "student-imsa/rev-b"
SOURCE_PATHS = ["firmware/core", "firmware/main", "firmware/CMakeLists.txt", "firmware/partitions.csv",
                "firmware/sdkconfig.defaults", "firmware/update-public-key.bin"]
UNVERIFIED = "Not yet run on a real adaptor. So far it's only been tested in an ESP32 emulator."
# Name in the release's ZIP -> name stage_board looks for.
IMAGES = {"bootloader/bootloader.bin": "bootloader.bin", "partition_table/partition-table.bin": "partitions.bin",
          "student_imsa.bin": "firmware.bin", "ota_data_initial.bin": "ota_data_initial.bin"}


def check_signature(image, public_key):
    """ESP-IDF's signature version 1: the image, a zero word, then r and s of ECDSA P-256 over SHA-256."""
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec, utils
    number = lambda data: int.from_bytes(data, "big")
    key = ec.EllipticCurvePublicNumbers(number(public_key[:32]), number(public_key[32:64]), ec.SECP256R1()).public_key()
    body, block = image[:-68], image[-68:]
    try:
        if block[:4] != bytes(4):
            raise InvalidSignature
        key.verify(utils.encode_dss_signature(number(block[4:36]), number(block[36:])), body, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature:
        fs.fail("the app isn't signed with the key in update-public-key.bin; adaptors would refuse it over Wi-Fi")


def unpack(release, into):
    """The USB images, checked against the ZIP's own SHA256SUMS."""
    with zipfile.ZipFile(release / "Student-IMSA-B-ESP32.zip") as z:
        sums = dict(reversed(line.split("  ", 1)) for line in z.read("SHA256SUMS").decode().splitlines())
        for name, target in IMAGES.items():
            data = z.read(name)
            if hashlib.sha256(data).hexdigest() != sums.get(name):
                fs.fail(f"{name} doesn't match SHA256SUMS")
            (into / target).write_bytes(data)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", type=Path, default=Path("~/work/student-imsa-adaptor"), help="student-imsa-adaptor checkout")
    ap.add_argument("--verified", action="store_true", help="this build has run on a real adaptor")
    fs.common_args(ap)
    args = ap.parse_args()

    catalog = fs.load_catalog()
    device = catalog["devices"][DEVICE]
    repo = args.repo.expanduser().resolve()
    release = repo / "firmware/release"
    site = fs.open_site(args.site, args.bench)
    commit = fs.source_commit(repo, ["firmware"], args.bench)
    if not args.bench:
        source, built = (fs.git(repo, "log", "-1", "--format=%H", "--", *paths) for paths in (SOURCE_PATHS, ["firmware/release"]))
        if fs.git(repo, "merge-base", source, built, check=False) != source:
            fs.fail("firmware/release is older than the firmware's source; run firmware/package.sh and commit it")

    with tempfile.TemporaryDirectory(prefix="student-imsa-") as tmp:
        built = Path(tmp)
        unpack(release, built)
        app = (built / "firmware.bin").read_bytes()
        check_signature(app, (repo / "firmware/update-public-key.bin").read_bytes())
        described = fs.check_image(built / "firmware.bin", device["chip"], app=True)
        version = described["version"]
        if described["project"] != "student_imsa":
            fs.fail(f"this is {described['project']}, not student_imsa")
        name = f"student-imsa-{version}.bin"
        if (release / name).read_bytes() != app:
            fs.fail(f"{name} for phones isn't the app in the USB set")

        manifest = fs.load_manifest(site)
        build = args.build or fs.next_build(manifest, device["series"])
        fs.say(f"student-imsa build {build}, firmware {version}, signature ok" + (" (bench)" if args.bench else f" from {commit[:7]}"))
        entry, _ = fs.stage_board(site, device["series"], build, DEVICE, device, built, commit, app_name=name, version=version,
                                  verified=args.verified, verified_note=UNVERIFIED, otadata_image=built / "ota_data_initial.bin")
    fs.add_release(site, manifest, device["series"], build, {DEVICE: entry}, args.notes, args.date, args.bench)
    fs.finish(site, catalog, f"student-imsa build {build}")


if __name__ == "__main__":
    main()
