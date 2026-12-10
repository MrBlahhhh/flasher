#!/usr/bin/env python3
"""Publish a methanol controller build (F56) to the flasher.

Builds from PWM_Controller_Canbus (private): the Rev E controller from firmware/ (xiao-s3-ptcan,
the F56 PT-CAN car build) and its round screen from screen/ (screen-lcd21), the methanol/* devices
in devices.json.

    python3 publish/publish_methanol.py --notes "What changed, one line"
    python3 publish/publish_methanol.py --only screen-lcd21 --notes "..."      the screen alone
    python3 publish/publish_methanol.py --unverified --notes "..."             not yet run on a car

Builds are marked verified (Matt, 2026-12-10: 0.5.43-ptcan runs on several cars) unless
--unverified is given. It refuses uncommitted firmware changes, runs `pio run` (unless
--no-build), checks each image is an ESP32-S3 image, reads the partition table, stages the screen's
boot clip, records the controller's version from src/version.h (with -ptcan for the PT-CAN build)
and the screen's PROJECT_VER, adds a methanol build, prunes each device to its newest build and
verifies the site. Then commit and push the site.
"""
import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402

SOURCE = "PWM_Controller_Canbus"
SCREEN_ENVS = {"screen-lcd21"}
SOURCE_PATHS = ["firmware/src", "firmware/include", "firmware/lib", "firmware/platformio.ini", "shared",
                "screen/src", "screen/platformio.ini", "screen/CMakeLists.txt", "screen/partitions.csv",
                "screen/sdkconfig.defaults", "screen/sdkconfig.lcd21.defaults", "screen/bootclip.py", "screen/boot"]
UNVERIFIED = "Not yet verified on a car."


def controller_version(project, env):
    text = (project / "src/version.h").read_text()
    major, minor, patch = (re.search(rf"#define MP_FW_{k}\s+(\d+)", text).group(1) for k in ("MAJOR", "MINOR", "PATCH"))
    ini = (project / "platformio.ini").read_text()
    section = re.search(rf"^\[env:{re.escape(env)}\](.*?)(?=^\[env:|\Z)", ini, re.S | re.M).group(1)
    ptcan = re.search(r"-DMP_PTCAN_LISTEN=1", section) is not None
    return f"{major}.{minor}.{patch}" + ("-ptcan" if ptcan else "")


def screen_version(project):
    return re.search(r'set\(PROJECT_VER\s+"([^"]+)"\)', (project / "CMakeLists.txt").read_text()).group(1)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", type=Path, default=Path("~/work/PWM_Controller_Canbus"), help="PWM_Controller_Canbus checkout")
    ap.add_argument("--only", nargs="+", metavar="ENV", help="publish just these envs")
    ap.add_argument("--unverified", action="store_true", help="this build hasn't been run on a car")
    fs.common_args(ap)
    args = ap.parse_args()

    catalog = fs.load_catalog()
    devices = fs.devices_from(catalog, SOURCE)
    by_env = {d["env"]: id_ for id_, d in devices.items()}
    envs = list(by_env)
    if args.only:
        unknown = [env for env in args.only if env not in by_env]
        if unknown:
            fs.fail(f"not an env this publishes: {', '.join(unknown)}; devices.json has {', '.join(by_env)}")
        envs = [env for env in envs if env in args.only]

    repo = args.repo.expanduser().resolve()
    project_of = lambda env: repo / ("screen" if env in SCREEN_ENVS else "firmware")
    site = fs.open_site(args.site, args.bench)
    commit = fs.source_commit(repo, SOURCE_PATHS, args.bench)
    for project in sorted({project_of(env) for env in envs}):
        mine = [env for env in envs if project_of(env) == project]
        if args.no_build:
            if not args.bench:
                for env in mine:
                    fs.check_built_after_commit(repo, SOURCE_PATHS, project / ".pio/build" / env / "firmware.bin")
        else:
            fs.pio_run(project, mine)

    manifest = fs.load_manifest(site)
    build = args.build or fs.next_build(manifest, "methanol")
    fs.say(f"methanol build {build}" + (" (bench)" if args.bench else f" from {commit[:7]}"))
    boards = {}
    for env in envs:
        id_ = by_env[env]
        project = project_of(env)
        version = screen_version(project) if env in SCREEN_ENVS else controller_version(project, env)
        entry, _ = fs.stage_board(site, "methanol", build, id_, devices[id_], project / ".pio/build" / env, commit,
                                  app_name=f"{env}-{version}-build{build}.bin", version=version,
                                  verified=not args.unverified, verified_note=UNVERIFIED)
        boards[id_] = entry
    fs.add_release(site, manifest, "methanol", build, boards, args.notes, args.date, args.bench)
    fs.finish(site, catalog, f"methanol build {build} ({', '.join(envs)})")


if __name__ == "__main__":
    main()
