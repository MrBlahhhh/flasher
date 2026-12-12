#!/usr/bin/env python3
"""Publish a pressure CAN node build to the flasher.

Builds from the pressure node's firmware repo (private; its name is the `source` of the
pressure-node devices in devices.json), from its firmware/ project: pressure_s3, the plain build,
and pressure_s3_lcd, the same firmware driving an LCD screen on J3 (devices.json: pressure-node/*).
The checkout is --repo, else $PRESSURE_NODE_REPO, else a checkout of that name beside this repo.

    python3 publish/publish_pressure.py --notes "What changed, one line"
    python3 publish/publish_pressure.py --verified --notes "..."     once it has been checked on the car
    python3 publish/publish_pressure.py --only pressure_s3 --notes "..."

Every build is marked "not yet verified on the car" unless --verified is given. It refuses
uncommitted firmware changes, runs `pio run` (unless --no-build), checks each image is an ESP32-S3
image, reads the partition table, records kFirmwareVersion from src/main.cpp, adds a
pressure-node build, prunes each device to its newest build and verifies the site. Then commit and
push the site.
"""
import argparse
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402

FAMILY = "pressure-node"
SOURCE_PATHS = ["firmware/src", "firmware/include", "firmware/lib", "firmware/platformio.ini", "shared"]
UNVERIFIED = "Not yet verified on the car: bring-up firmware, so far run on the bench only."


def family_source(catalog):
    """The one source repo the pressure-node devices are built from, as devices.json names it."""
    sources = {d.get("source") for d in catalog["devices"].values()
               if d.get("family") == FAMILY and d.get("env") and not d.get("comingSoon")}
    if len(sources) != 1 or None in sources:
        fs.fail(f"devices.json should give every {FAMILY} device one source; it has {sorted(map(str, sources))}")
    return sources.pop()


def default_repo(source):
    """$PRESSURE_NODE_REPO, else the checkout named after the source next to this repo's checkout."""
    env = os.environ.get("PRESSURE_NODE_REPO")
    if env:
        return Path(env).expanduser().resolve()
    return Path(__file__).resolve().parents[2] / source


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", type=Path, default=None,
                    help="the firmware repo's checkout (default $PRESSURE_NODE_REPO, else beside this repo)")
    ap.add_argument("--only", nargs="+", metavar="ENV", help="publish just these envs")
    ap.add_argument("--verified", action="store_true", help="this build has been checked on the car")
    ap.add_argument("--unverified-note", default=UNVERIFIED, help="what the page says about an unverified build")
    fs.common_args(ap)
    args = ap.parse_args()

    catalog = fs.load_catalog()
    source = family_source(catalog)
    devices = fs.devices_from(catalog, source)
    by_env = {d["env"]: id_ for id_, d in devices.items()}
    envs = list(by_env)
    if args.only:
        unknown = [env for env in args.only if env not in by_env]
        if unknown:
            fs.fail(f"not an env this publishes: {', '.join(unknown)}; devices.json has {', '.join(by_env)}")
        envs = [env for env in envs if env in args.only]

    repo = default_repo(source) if args.repo is None else args.repo.expanduser().resolve()
    if not repo.is_dir():
        fs.fail(f"no firmware checkout at {repo}: give --repo or set PRESSURE_NODE_REPO")
    project = repo / "firmware"
    site = fs.open_site(args.site, args.bench)
    commit = fs.source_commit(repo, SOURCE_PATHS, args.bench)
    version = re.search(r'kFirmwareVersion\[\]\s*=\s*"([^"]+)"', (project / "src/main.cpp").read_text()).group(1)
    if args.no_build:
        if not args.bench:
            for env in envs:
                fs.check_built_after_commit(repo, SOURCE_PATHS, project / ".pio/build" / env / "firmware.bin")
    else:
        fs.pio_run(project, envs)

    manifest = fs.load_manifest(site)
    build = args.build or fs.next_build(manifest, "pressure-node")
    fs.say(f"pressure-node build {build}, firmware {version}" + (" (bench)" if args.bench else f" from {commit[:7]}"))
    boards = {}
    for env in envs:
        id_ = by_env[env]
        entry, _ = fs.stage_board(site, "pressure-node", build, id_, devices[id_], project / ".pio/build" / env, commit,
                                  app_name=f"{env}-{version}-build{build}.bin", version=version,
                                  verified=args.verified, verified_note=args.unverified_note)
        boards[id_] = entry
    fs.add_release(site, manifest, "pressure-node", build, boards, args.notes, args.date, args.bench)
    fs.finish(site, catalog, f"pressure-node build {build} ({', '.join(envs)})")


if __name__ == "__main__":
    main()
