#!/usr/bin/env python3
"""One-off, 2026-12-10: copy what the old flasher site published into this one, unchanged.

The old site was esp32-shift-light-R53-mini's gh-pages: the R53 page at its root (releases.json,
builds 9, 17, 18 and 19) and one page per car in a folder (86/ was the only one published). This
copies each device's newest build there, binaries and metadata as they are, into
firmware/<series>/<build>/<env>/ here, checks every file against the old manifest's size, md5 and
sha256, and rewrites only the paths. Nothing is rebuilt; the Bluetooth signatures stay valid
because they sign the file's bytes, not its path. Kept for the record of where each build came from.

    python3 publish/migrate_legacy.py --old ~/work/esp32-shift-light-R53-mini-gh-pages
"""
import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402

# (old manifest, old board key) -> new device id. Series and env come from devices.json.
R53 = {"esp32-c3": "shiftlight/r53", "s3mini-r53": "shiftlight/r53-s3",
       "xiao_esp32s3": "r53-bridge/plain", "xiao_esp32s3_lcd": "r53-bridge/screen",
       "screen-lcd21": "r53-screen/lcd21", "screen-lcd21-ble": "r53-screen/lcd21-ble",
       "screen-lcd28c": "r53-screen/lcd28c", "screen-lcd28c-ble": "r53-screen/lcd28c-ble",
       "screen-amoled175": "r53-screen/amoled175", "screen-amoled241": "r53-screen/amoled241",
       "screen-amoled241v1": "r53-screen/amoled241v1"}
CARS = {"86": {"esp32-c3": "shiftlight/86"}}


def copy_file(old_root, file, new_prefix, dest_dir):
    src = old_root / file["path"]
    data = src.read_bytes()
    if len(data) != file["size"] or hashlib.sha256(data).hexdigest() != file["sha256"] \
            or ("md5" in file and hashlib.md5(data).hexdigest() != file["md5"]):
        fs.fail(f"{src} doesn't match the old manifest")
    dest = dest_dir / src.name
    if not dest.exists():
        shutil.copyfile(src, dest)
    return {**file, "path": f"{new_prefix}/{src.name}"}


def migrate(old_root, mapping, catalog, site, manifest, origin):
    old = json.loads((old_root / "releases.json").read_text())
    newest = {}
    for release in old["releases"]:
        for key in release["boards"]:
            newest[key] = max(newest.get(key, 0), release["build"])
    for release in old["releases"]:
        for key, entry in release["boards"].items():
            if key not in mapping or newest[key] != release["build"]:
                print(f"skipped {origin} build {release['build']} {key}: " + ("not a device here" if key not in mapping else "replaced by a newer build"))
                continue
            device_id = mapping[key]
            device = catalog["devices"][device_id]
            series, build, env = device["series"], release["build"], device["env"]
            prefix = f"firmware/{series}/{build}/{env}"
            dest = site / prefix
            dest.mkdir(parents=True, exist_ok=True)
            new = {
                "env": env,
                "source": device["source"],
                "sourceRepo": entry.get("sourceRepo"),
                "sourceCommit": entry.get("sourceCommit") or release.get("sourceCommit"),
                "version": str(entry["firmwareBuild"]) if entry.get("firmwareBuild") else entry.get("screenVersion"),
                "verified": device.get("verified", True) is not False,
                "partitionTable": entry["partitionTable"],
                "partitions": entry["partitions"],
                "update": [copy_file(old_root, f, prefix, dest) for f in entry["update"]],
                "fresh": [copy_file(old_root, f, prefix, dest) for f in entry["fresh"]],
                "ota": copy_file(old_root, entry["ota"], prefix, dest) if entry.get("ota") else None,
            }
            for extra in ("firmwareBuild", "screenVersion", "bootClip"):
                if entry.get(extra) is not None:
                    new[extra] = entry[extra]
            new["migratedFrom"] = f"{origin} build {build} {key}"
            target = next((r for r in manifest["releases"] if r["series"] == series and r["build"] == build), None)
            if not target:
                target = {"series": series, "build": build, "date": release["date"], "bench": release["bench"],
                          "notes": release["notes"], "boards": {}}
                manifest["releases"].append(target)
            target["boards"][device_id] = new
            print(f"{origin} build {build} {key} -> {series} build {build} {device_id}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--old", type=Path, required=True, help="esp32-shift-light-R53-mini gh-pages worktree")
    ap.add_argument("--site", type=Path, default=fs.DEFAULT_SITE)
    args = ap.parse_args()
    old, site = args.old.expanduser().resolve(), args.site.expanduser().resolve()
    catalog = fs.load_catalog()
    manifest = fs.load_manifest(site)
    migrate(old, R53, catalog, site, manifest, "esp32-shift-light-R53-mini/releases.json")
    for folder, mapping in CARS.items():
        migrate(old / folder, mapping, catalog, site, manifest, f"esp32-shift-light-R53-mini/{folder}/releases.json")
    fs.save_manifest(site, manifest)
    fs.copy_page(site)
    problems = fs.verify(site, catalog)
    for line in problems:
        print(f"  {line}")
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
