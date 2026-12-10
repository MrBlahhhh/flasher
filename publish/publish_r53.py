#!/usr/bin/env python3
"""Publish an R53 K-line + CAN board and dash screen build to the flasher.

Both build from the R53 bridge repo (R53_Mini_Kline_Canbus_Logger_Shiftlight, private): the
K-line + CAN board (XIAO ESP32-S3, plain and screen builds) from firmware/esp32_shiftlight_wideband,
the dash screens from screen/. Which envs: every r53-bridge/* and r53-screen/* device in
devices.json, so a new screen is published once it's in the catalog.

    python3 publish/publish_r53.py --notes "What changed, one line"
    python3 publish/publish_r53.py --no-screens --notes "..."              the K-line + CAN board alone
    python3 publish/publish_r53.py --only screen-lcd28c screen-lcd28c-ble --notes "..."
    python3 publish/publish_r53.py --bench --site /tmp/flasher --notes "test"

It refuses uncommitted firmware changes, runs `pio run` for each env (unless --no-build), checks
each image is for its device's chip, reads each partition table for its layout (otadata, NVS, the
screens' boot clip), and adds one R53-series build carrying them all with their commit. The
bridge's entries record CAPS_FIRMWARE_BUILD from main.cpp, the screens' their app version. Then
it prunes each device to its newest build and verifies the site. Commit and push the site after.
"""
import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402

SOURCE = "R53_Mini_Kline_Canbus_Logger_Shiftlight"
BRIDGE_DIR = "firmware/esp32_shiftlight_wideband"
SCREEN_DIR = "screen"
PROJECT_DIR = {"r53-bridge": BRIDGE_DIR, "r53-screen": SCREEN_DIR}
# Source that goes into an image; anything uncommitted here and the build's commit would lie.
SOURCE_PATHS = [f"{BRIDGE_DIR}/src", f"{BRIDGE_DIR}/include", f"{BRIDGE_DIR}/lib", f"{BRIDGE_DIR}/platformio.ini",
                f"{SCREEN_DIR}/src", f"{SCREEN_DIR}/platformio.ini", f"{SCREEN_DIR}/CMakeLists.txt",
                f"{SCREEN_DIR}/partitions.csv", f"{SCREEN_DIR}/sdkconfig*.defaults", f"{SCREEN_DIR}/dependencies.lock",
                f"{SCREEN_DIR}/bootclip.py", f"{SCREEN_DIR}/boot", "shared"]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", type=Path, default=Path("~/work/R53_Mini_Kline_Canbus_Logger_Shiftlight"),
                    help="R53_Mini_Kline_Canbus_Logger_Shiftlight checkout")
    ap.add_argument("--no-screens", action="store_true", help="the K-line + CAN board only")
    # A release can carry any set of devices; each device is offered its newest. So one build can
    # go out without republishing the others, e.g. a screen before the bridge beside it is proven.
    ap.add_argument("--only", nargs="+", metavar="ENV", help="publish just these envs")
    fs.common_args(ap)
    args = ap.parse_args()

    catalog = fs.load_catalog()
    devices = fs.devices_from(catalog, SOURCE)
    by_env = {d["env"]: id_ for id_, d in devices.items()}
    envs = [d["env"] for d in devices.values() if not (args.no_screens and d["family"] == "r53-screen")]
    if args.only:
        unknown = [env for env in args.only if env not in by_env]
        if unknown:
            fs.fail(f"not an env this publishes: {', '.join(unknown)}; devices.json has {', '.join(by_env)}")
        envs = [env for env in envs if env in args.only]
    if not envs:
        fs.fail("nothing to publish")

    repo = args.repo.expanduser().resolve()
    site = fs.open_site(args.site, args.bench)
    commit = fs.source_commit(repo, SOURCE_PATHS, args.bench)
    main_cpp = (repo / BRIDGE_DIR / "src/main.cpp").read_text()
    firmware_build = int(re.search(r"#define\s+CAPS_FIRMWARE_BUILD\s+(\d+)", main_cpp).group(1))

    def project(env):
        device = devices[by_env[env]]
        return repo / device.get("projectDir", PROJECT_DIR[device["family"]])

    if args.no_build:
        if not args.bench:
            for env in envs:
                fs.check_built_after_commit(repo, SOURCE_PATHS, project(env) / ".pio/build" / env / "firmware.bin")
    else:
        for folder in dict.fromkeys(project(env) for env in envs):
            fs.pio_run(folder, [env for env in envs if project(env) == folder])

    manifest = fs.load_manifest(site)
    build = args.build or fs.next_build(manifest, "r53")
    fs.say(f"r53 build {build}" + (" (bench)" if args.bench else f" from {commit[:7]}"))
    boards = {}
    for env in envs:
        id_ = by_env[env]
        device = devices[id_]
        bridge = device["family"] == "r53-bridge"
        built = project(env) / ".pio/build" / env
        entry, desc = fs.stage_board(site, "r53", build, id_, device, built, commit,
                                     app_name=f"{'bridge-' + env if bridge else env}-build{build}.bin",
                                     verified=device.get("verified", True) is not False)
        if bridge:
            entry["version"] = str(firmware_build)
            entry["firmwareBuild"] = firmware_build
        else:
            entry["version"] = desc["version"]
            entry["screenVersion"] = desc["version"]
        boards[id_] = entry
    fs.add_release(site, manifest, "r53", build, boards, args.notes, args.date, args.bench)
    fs.finish(site, catalog, f"r53 build {build} ({', '.join(envs)})")


if __name__ == "__main__":
    main()
