#!/usr/bin/env python3
"""Publish a shift light build for one car (or both R53 boards) to the flasher.

Every car's shift light builds from esp32-shift-light-twins, one PlatformIO env per car
(devices.json: the shiftlight/* devices and their env). The car is what a fresh install starts
as. Each car has its own build numbers (its series); the R53's C3 and S3 SuperMini boards share
the R53 series with the K-line + CAN board and the dash screens.

    python3 publish/publish_shiftlight.py --car 86 --notes "What changed, one line"
    python3 publish/publish_shiftlight.py --car r53 r53-s3 --notes "..."      both R53 boards, one build
    python3 publish/publish_shiftlight.py --car e9x --unverified --notes "..."  a car whose RPM frame isn't read yet
    python3 publish/publish_shiftlight.py --car haltech --bench --site /tmp/flasher --notes "test"

It refuses uncommitted changes in the firmware's source, runs `pio run` for each env (unless
--no-build), checks each image is for the device's chip, reads the partition table, signs the app
for Bluetooth updates from the Shift Light app with the release key (default
~/.config/methanol-keys/shiftlight-ota-signing.pem, checked against src/ota_key.h), adds the
build, prunes each device to its newest build and verifies the site. Then commit and push the site.
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402

SOURCE = "esp32-shift-light-twins"
SOURCE_PATHS = ["src", "include", "lib", "platformio.ini", "cars", "*.csv"]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", type=Path, default=Path("~/work/esp32-shift-light-twins"), help="esp32-shift-light-twins checkout")
    ap.add_argument("--car", nargs="+", required=True, metavar="CAR", help="shiftlight/<CAR> in devices.json: r53, r53-s3, 86, e8x, e9x, haltech, f56")
    ap.add_argument("--unverified", action="store_true", help="publish a car whose RPM frame hasn't been read off the car (devices.json verified false)")
    ap.add_argument("--key", type=Path, default=fs.OTA_KEY, help="the Bluetooth update release key (never in a repo)")
    fs.common_args(ap)
    args = ap.parse_args()

    catalog = fs.load_catalog()
    devices = fs.devices_from(catalog, SOURCE)
    ids = [f"shiftlight/{car}" for car in args.car]
    unknown = [id_ for id_ in ids if id_ not in devices]
    if unknown:
        fs.fail(f"not a shift light this publishes: {', '.join(unknown)}; there are {', '.join(i.split('/')[1] for i in devices)}")
    series = {devices[id_]["series"] for id_ in ids}
    if len(series) != 1:
        fs.fail("those cars have their own build numbers; publish them one at a time")
    series = series.pop()
    for id_ in ids:
        if devices[id_].get("verified") is False and not (args.unverified or args.bench):
            fs.fail(f"{devices[id_]['verifiedNote']} Pass --unverified to publish it anyway.")

    repo = args.repo.expanduser().resolve()
    site = fs.open_site(args.site, args.bench)
    commit = fs.source_commit(repo, SOURCE_PATHS, args.bench)
    envs = [devices[id_]["env"] for id_ in ids]
    if args.no_build:
        for env in envs:
            if not args.bench:
                fs.check_built_after_commit(repo, SOURCE_PATHS, repo / ".pio/build" / env / "firmware.bin")
    else:
        fs.pio_run(repo, envs)

    manifest = fs.load_manifest(site)
    build = args.build or fs.next_build(manifest, series)
    fs.say(f"{series} build {build}" + (" (bench)" if args.bench else f" from {commit[:7]}"))
    key = args.key.expanduser()
    boards = {}
    for id_ in ids:
        device = devices[id_]
        sign = (key, repo)
        if args.bench and not key.exists():
            fs.say("  no signing key, so no Bluetooth update for this bench build")
            sign = None
        entry, _ = fs.stage_board(site, series, build, id_, device, repo / ".pio/build" / device["env"], commit,
                                  app_name=f"shiftlight-{device['env']}-build{build}.bin",
                                  verified=device.get("verified", True) is not False, ota=sign)
        boards[id_] = entry
    fs.add_release(site, manifest, series, build, boards, args.notes, args.date, args.bench)
    fs.finish(site, catalog, f"{series} build {build} ({', '.join(ids)})")


if __name__ == "__main__":
    main()
