"""What every publisher shares: the site, its manifest, and the checks on each image.

GitHub Pages serves docs/ on main. Use --site or $FLASHER_SITE for a scratch copy.
The page (site/ in this repo) is copied into it on every publish. Builds go in releases.json and
their images under firmware/<series>/<build>/<env>/. README.md has the manifest format.
"""
import base64
import datetime
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGE_DIR = ROOT / "site"
PAGE_FILES = [
    "index.html", "flasher.js", "style.css", "devices.json",
    "esp32.svg", "shift.svg", "dash.svg", "square.svg", "rect.svg",
    "bridge.svg", "pressure.svg", "methanol.svg", "student-imsa.svg",
]
LIVE_SITE = ROOT / "docs"
DEFAULT_SITE = Path(os.environ.get("FLASHER_SITE", LIVE_SITE)).expanduser()
OTA_KEY = Path("~/.config/methanol-keys/shiftlight-ota-signing.pem").expanduser()
PIO = Path("~/.platformio/penv/bin/pio").expanduser()
BOOT_APP0 = Path("~/.platformio/packages/framework-arduinoespressif32/tools/partitions/boot_app0.bin").expanduser()

# Byte 12 of an ESP image header names the chip it was built for (esptool's IMAGE_CHIP_ID).
CHIP_IDS = {"ESP32": 0, "ESP32-S2": 2, "ESP32-C3": 5, "ESP32-S3": 9, "ESP32-C2": 12, "ESP32-C6": 13,
            "ESP32-H2": 16, "ESP32-P4": 18, "ESP32-C61": 20, "ESP32-C5": 23}
# Where the ROM loads the second-stage bootloader from.
BOOTLOADER_OFFSET = {"ESP32": 0x1000, "ESP32-S2": 0x1000, "ESP32-P4": 0x2000}
APP_DESC_MAGIC = 0xABCD5432
PART_TYPE_DATA, PART_SUBTYPE_NVS = 1, 0x02
# The screens' boot clip partition (bootclip.py in each screen project): one or more records of an
# 8-byte magic, the clip's length (u32) and four lettering bytes, then the MJPEG. "R5CLIP01" is the
# R53 screens' (one clip), "PWCLIP01" the methanol screen's (one record per clip, back to back).
# A board with no clip gets 16 bytes of 0xFF.
CLIP_MAGICS = (b"R5CLIP01", b"PWCLIP01")
CLIP_EMPTY = b"\xff" * 16


class PublishError(SystemExit):
    pass


def fail(text):
    raise PublishError(f"publish: {text}")


def say(text):
    print(text, flush=True)


# ---------------------------------------------------------------- source

def git(repo, *args, check=True):
    result = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True)
    if check and result.returncode:
        fail(f"git {' '.join(args)} in {repo}: {result.stderr.strip()}")
    return result.stdout.strip()


def source_commit(repo, paths, bench):
    """HEAD of a clean source tree. Anything uncommitted that goes into the image and the build's
    commit would lie, so it refuses unless this is a bench build (which records no commit)."""
    dirty = git(repo, "status", "--porcelain", "--", *paths)
    if dirty:
        if not bench:
            fail(f"uncommitted firmware changes in {repo}:\n{dirty}\nCommit them first, or use --bench for a local test.")
        say(f"Bench build from a dirty tree:\n{dirty}")
    if bench:
        return None
    commit = git(repo, "rev-parse", "HEAD")
    if not git(repo, "branch", "-r", "--contains", commit, check=False):
        say(f"WARNING: {commit[:7]} is not on any remote branch of {repo.name} yet. Push it, so the commit the page names exists.")
    return commit


def pio_run(project, envs):
    pio = str(PIO) if PIO.exists() else shutil.which("pio")
    if not pio:
        fail("pio not found (PlatformIO)")
    say(f"Building {', '.join(envs)} in {project}")
    if subprocess.run([pio, "run", *sum((["-e", env] for env in envs), [])], cwd=project).returncode:
        fail(f"pio run failed in {project}; nothing was published")


def check_built_after_commit(repo, paths, image):
    """--no-build: the image has to be newer than the last commit that changed its source."""
    committed = int(git(repo, "log", "-1", "--format=%ct", "--", *paths) or 0)
    built = int(image.stat().st_mtime)
    if built < committed:
        fail(f"{image} was built before the last source commit; build it again or drop --no-build")


# ---------------------------------------------------------------- images

def check_image(path, chip, app):
    """An ESP image for this chip. For an app, returns its description (project name, version)."""
    data = path.read_bytes()
    if not data or data[0] != 0xE9:
        fail(f"{path} is not an ESP image")
    chip_id = struct.unpack_from("<H", data, 12)[0]
    if chip_id != CHIP_IDS[chip]:
        fail(f"{path} is built for chip id {chip_id}, not the {chip} ({CHIP_IDS[chip]})")
    if not app:
        return None
    at = data.find(struct.pack("<I", APP_DESC_MAGIC))
    if at < 0:
        fail(f"{path} has no app description")
    version = data[at + 16:at + 48].split(b"\0")[0].decode(errors="replace")
    project = data[at + 48:at + 80].split(b"\0")[0].decode(errors="replace")
    return {"version": version, "project": project}


def read_partitions(path):
    """partitions.bin: 32-byte records, AA 50, type, subtype, offset, size, 16-byte label, flags,
    up to an EB EB md5 record or erased flash. label -> (type, subtype, offset, size)."""
    table = {}
    data = path.read_bytes()
    for i in range(0, len(data) - 31, 32):
        magic, ptype, subtype, offset, size, label = struct.unpack_from("<HBBII16s", data, i)
        if magic != 0x50AA:
            break
        table[label.split(b"\0")[0].decode()] = (ptype, subtype, offset, size)
    if not table:
        fail(f"{path} has no partitions")
    return table


def describe(path, what, offset, rel):
    data = path.read_bytes()
    return {"what": what, "path": rel, "offset": hex(offset), "size": len(data),
            "md5": hashlib.md5(data).hexdigest(), "sha256": hashlib.sha256(data).hexdigest()}


def boot_app0():
    """What `pio run -t upload` writes at otadata: 8 KB with ota_seq 1, which boots app0."""
    data = BOOT_APP0.read_bytes() if BOOT_APP0.exists() else b""
    if len(data) != 0x2000 or struct.unpack_from("<I", data, 0)[0] != 1:
        fail(f"{BOOT_APP0} is not the 8 KB otadata with ota_seq 1")
    return BOOT_APP0


# ---------------------------------------------------------------- Bluetooth update signing

def firmware_public_key(firmware_repo):
    """The PEM in the shift light firmware's src/ota_key.h, one quoted line per PEM line."""
    header = (firmware_repo / "src" / "ota_key.h").read_text()
    lines = re.findall(r'"([^"]*)\\n"', header)
    if not lines or lines[0] != "-----BEGIN PUBLIC KEY-----":
        fail(f"no public key in {firmware_repo}/src/ota_key.h")
    return "\n".join(lines) + "\n"


def image_digest(path):
    """The SHA-256 esptool appends to the image: what a board running it reports."""
    data = path.read_bytes()
    if data[23] != 1:
        fail(f"{path} has no appended SHA-256 (header byte 23 is {data[23]})")
    body, appended = data[:-32], data[-32:]
    if hashlib.sha256(body).digest() != appended:
        fail(f"{path}'s appended SHA-256 doesn't match its contents")
    return appended.hex()


def ota_entry(image, rel, key, firmware_repo):
    """The manifest's `ota` block: the app image signed with the release key (ECDSA P-256 over the
    SHA-256 of the file), checked against the public key the firmware carries before it ships.
    The private key is never copied or printed; openssl reads it where it is."""
    if not key.exists():
        fail(f"signing key {key} is missing; boards won't take an unsigned image over Bluetooth")
    with tempfile.TemporaryDirectory(prefix="ota-sign-") as tmp:
        sig, pub = Path(tmp) / "image.sig", Path(tmp) / "ota_key.pem"
        pub.write_text(firmware_public_key(firmware_repo))
        signed = subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(key), "-out", str(sig), str(image)],
                                capture_output=True, text=True)
        if signed.returncode:
            fail(f"openssl couldn't sign {image}: {signed.stderr.strip()}")
        checked = subprocess.run(["openssl", "dgst", "-sha256", "-verify", str(pub), "-signature", str(sig), str(image)],
                                 capture_output=True, text=True)
        if checked.returncode:
            fail(f"the signature on {image} doesn't verify against src/ota_key.h; is {key} the release key?")
        signature = base64.b64encode(sig.read_bytes()).decode()
    data = image.read_bytes()
    return {"path": rel, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(),
            "imageDigest": image_digest(image), "signature": signature}


# ---------------------------------------------------------------- catalog and site

def load_catalog():
    return json.loads((PAGE_DIR / "devices.json").read_text())


def devices_from(catalog, source):
    """Device id -> device, for the devices one source repo builds (and that have an env)."""
    return {id_: d for id_, d in catalog["devices"].items()
            if d.get("source") == source and d.get("env") and not d.get("comingSoon")}


def open_site(path, bench):
    """Refuse test images on Pages and live publishes from a stale checkout."""
    site = Path(path).expanduser().resolve()
    if bench and site in (LIVE_SITE.resolve(), DEFAULT_SITE.resolve()):
        fail("a bench build goes into a scratch --site, never the live site")
    site.mkdir(parents=True, exist_ok=True)
    if site == LIVE_SITE.resolve() and git(ROOT, "branch", "--show-current") != "main":
        fail("publish docs/ from main")
    if site == LIVE_SITE.resolve() or (site / ".git").exists():
        git(site, "fetch", "-q", check=False)
        behind = git(site, "rev-list", "--count", "HEAD..@{u}", check=False)
        if behind and behind != "0":
            fail(f"{site} is {behind} commits behind its remote: git -C {site} pull --ff-only first")
    return site


def load_manifest(site):
    path = site / "releases.json"
    if path.exists():
        return json.loads(path.read_text())
    return {"schema": 2, "releases": []}


def save_manifest(site, manifest):
    manifest["releases"].sort(key=lambda r: (r["series"], -r["build"]))
    (site / "releases.json").write_text(json.dumps(manifest, indent=2) + "\n")


def next_build(manifest, series):
    return 1 + max([r["build"] for r in manifest["releases"] if r["series"] == series] + [0])


def copy_page(site):
    for name in PAGE_FILES:
        shutil.copyfile(PAGE_DIR / name, site / name)
    (site / ".nojekyll").touch()


def stage_board(site, series, build, device_id, device, built, commit, *, app_name=None, version=None,
                verified=True, verified_note=None, ota=None, extra=None, otadata_image=None):
    """Copy one device's images out of a PlatformIO build dir into the site and return its
    manifest entry. Checks the chip id of each image, reads the partition table for where the app,
    otadata, NVS and a boot clip live, and makes sure Update never writes over NVS.

    ota: (signing key, firmware repo) to sign the app for Bluetooth updates, or None.
    otadata_image: the project's own 8 KB otadata, in place of Arduino's boot_app0.bin."""
    env, chip = device["env"], device["chip"]
    dest = site / "firmware" / series / str(build) / env
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    rel = lambda name: f"firmware/{series}/{build}/{env}/{name}"
    app_name = app_name or f"{env}-build{build}.bin"
    for src, name in [("bootloader.bin", "bootloader.bin"), ("partitions.bin", "partitions.bin"), ("firmware.bin", app_name)]:
        if not (built / src).exists():
            fail(f"{built / src} is missing; did the build run?")
        shutil.copyfile(built / src, dest / name)
    check_image(dest / "bootloader.bin", chip, app=False)
    desc = check_image(dest / app_name, chip, app=True)
    table = read_partitions(dest / "partitions.bin")

    app_part = table.get("app0") or table.get("ota_0") or table.get("factory")
    if not app_part:
        fail(f"{env}: no app0, ota_0 or factory partition")
    app_offset, app_room = app_part[2], app_part[3]
    app_size = (dest / app_name).stat().st_size
    if app_size > app_room:
        fail(f"{env}: the app is {app_size} bytes and its partition holds {app_room}")
    end = max(offset + size for _, _, offset, size in table.values())
    if device.get("flashMB") and end > device["flashMB"] << 20:
        fail(f"{env}: the partition table runs to {hex(end)}, past {device['flashMB']} MB")

    app = describe(dest / app_name, "app", app_offset, rel(app_name))
    bootloader = describe(dest / "bootloader.bin", "bootloader", BOOTLOADER_OFFSET.get(chip, 0x0), rel("bootloader.bin"))
    partitions = describe(dest / "partitions.bin", "partitions", 0x8000, rel("partitions.bin"))
    update, fresh = [app], [bootloader, partitions]
    if "otadata" in table:
        # app0/app1: Update points the bootloader at app0 after writing it, since a board updated
        # over Bluetooth boots app1 and writing app0 alone would change nothing it runs. Otadata
        # goes after the app: if the write stops in between, it still names what booted before.
        if table["otadata"][3] != 0x2000:
            fail(f"{env}: otadata is {table['otadata'][3]} bytes, not 8 KB")
        selector = otadata_image or boot_app0()
        if selector.stat().st_size != 0x2000:
            fail(f"{selector} is not 8 KB")
        shutil.copyfile(selector, dest / selector.name)
        otadata = describe(dest / selector.name, "otadata", table["otadata"][2], rel(selector.name))
        update.append(otadata)
        fresh.append(otadata)
    fresh.append(app)
    clip = None
    if "bootclip" in table and (built / "bootclip.bin").exists():
        clip = stage_bootclip(built, dest, env, table["bootclip"], rel)
        update.append(clip)
        fresh.append(clip)

    # NVS holds the saved settings: Update must never write into it.
    for file in update:
        start, stop = int(file["offset"], 16), int(file["offset"], 16) + file["size"]
        for label, (ptype, subtype, offset, size) in table.items():
            if ptype == PART_TYPE_DATA and subtype == PART_SUBTYPE_NVS and start < offset + size and offset < stop:
                fail(f"{env}: Update's {file['what']} at {file['offset']} would overwrite NVS partition {label}")

    entry = {
        "env": env,
        "source": device.get("source"),
        "sourceRepo": None,
        "sourceCommit": commit,
        "version": version if version is not None else None,
        "verified": verified,
        "partitionTable": {"offset": "0x8000", "size": partitions["size"], "md5": partitions["md5"]},
        "partitions": {label: hex(offset) for label, (_, _, offset, _) in table.items()},
        "update": update,
        "fresh": fresh,
        "ota": None,
    }
    if not verified:
        entry["verifiedNote"] = verified_note or device.get("verifiedNote") or "Not yet verified on the car."
    if clip:
        entry["bootClip"] = (dest / "bootclip.bin").read_bytes() != CLIP_EMPTY
    if extra:
        entry.update(extra)
    if ota:
        key, firmware_repo = ota
        entry["ota"] = ota_entry(dest / app_name, rel(app_name), key, firmware_repo)
    say(f"  {device_id} ({env}): app {app_size} bytes of {app_room}"
        + (f", {desc['project']} {desc['version']}" if desc else "")
        + (", signed for Bluetooth" if entry["ota"] else ""))
    say(f"    update: {', '.join(f['offset'] + ' ' + f['what'] for f in update)}")
    say(f"    fresh:  erase, {', '.join(f['offset'] + ' ' + f['what'] for f in fresh)}")
    return entry, desc


def stage_bootclip(built, dest, env, part, rel):
    """What `pio run -t upload` writes as well (bootclip.py), on Update too, so a new clip reaches
    a screen that keeps its settings."""
    _, _, offset, size = part
    shutil.copyfile(built / "bootclip.bin", dest / "bootclip.bin")
    clip = (dest / "bootclip.bin").read_bytes()
    if clip != CLIP_EMPTY:
        # Walk the records: each needs a known magic, a JPEG start, and they must end exactly at the end.
        at = 0
        while at < len(clip):
            if len(clip) - at < 18 or clip[at:at + 8] not in CLIP_MAGICS:
                fail(f"{env}: bootclip.bin has no clip header at {at}")
            length = struct.unpack_from("<I", clip, at + 8)[0]
            if clip[at + 16:at + 18] != b"\xff\xd8":
                fail(f"{env}: the boot clip at {at} doesn't start with a JPEG frame")
            at += 16 + length
        if at != len(clip):
            fail(f"{env}: bootclip.bin's clip lengths don't add up to its size")
    if len(clip) > size:
        fail(f"{env}: the boot clip is {len(clip)} bytes, its partition {size}")
    return describe(dest / "bootclip.bin", "bootclip", offset, rel("bootclip.bin"))


def add_release(site, manifest, series, build, boards, notes, date, bench):
    manifest["releases"] = [r for r in manifest["releases"] if not (r["series"] == series and r["build"] == build)]
    release = {"series": series, "build": build, "date": date, "bench": bench, "notes": notes, "boards": boards}
    manifest["releases"].append(release)
    save_manifest(site, manifest)
    if not bench:
        changelog = load_changelog(site)
        log_release(changelog, release)
        save_changelog(site, changelog)


# The page's per-device changelog: every build ever published with its notes, which prune leaves
# alone. Only the version per device is kept, not the images. publish/changelog.py rebuilds it
# from the site's git history.
def load_changelog(site):
    path = site / "changelog.json"
    if path.exists():
        return json.loads(path.read_text())
    return {"schema": 1, "entries": []}


def log_release(changelog, release):
    """Add a release, or replace the entry for the same series and build."""
    series, build = release["series"], release["build"]
    changelog["entries"] = [e for e in changelog["entries"] if not (e["series"] == series and e["build"] == build)]
    changelog["entries"].append({
        "series": series, "build": build, "date": release.get("date"), "notes": release.get("notes", ""),
        "boards": {device: entry.get("version") for device, entry in release["boards"].items()},
    })


def save_changelog(site, changelog):
    changelog["entries"].sort(key=lambda e: (e["date"] or "", e["series"], e["build"]), reverse=True)
    (site / "changelog.json").write_text(json.dumps(changelog, indent=2, ensure_ascii=False) + "\n")


# ---------------------------------------------------------------- prune and verify

def prune(site, catalog=None):
    """Only each device's newest build stays: a release keeps the devices it's the newest for and
    loses the rest, and goes when none are left. Devices the catalog doesn't offer go too, since
    nothing can pick them. Git keeps every old image in the site's history. Returns what went."""
    catalog = catalog or load_catalog()
    offered = {id_ for id_, d in catalog["devices"].items() if not d.get("comingSoon")}
    manifest = load_manifest(site)
    newest = {}
    for release in manifest["releases"]:
        for device in release["boards"]:
            newest[device] = max(newest.get(device, 0), release["build"])
    gone, kept = [], []
    for release in manifest["releases"]:
        series, build = release["series"], release["build"]
        for device in list(release["boards"]):
            if device in offered and newest[device] == build:
                continue
            why = "not offered by the page" if device not in offered else f"replaced by build {newest[device]}"
            env = release["boards"][device].get("env")
            del release["boards"][device]
            if env:
                shutil.rmtree(site / "firmware" / series / str(build) / env, ignore_errors=True)
            gone.append(f"{series} build {build} {device}: {why}")
        folder = site / "firmware" / series / str(build)
        if release["boards"]:
            kept.append(release)
        else:
            shutil.rmtree(folder, ignore_errors=True)
            gone.append(f"{series} build {build}: nothing left in it")
    manifest["releases"] = kept
    save_manifest(site, manifest)
    for folder in sorted((site / "firmware").glob("*"), reverse=True) if (site / "firmware").exists() else []:
        if folder.is_dir() and not any(folder.iterdir()):
            folder.rmdir()
    return gone


def verify(site, catalog=None, quiet=False):
    """Every file the manifest names is there with its size, md5 and sha256; every device is in
    the catalog and its build in its series' folder; no image is left over. Returns problems."""
    catalog = catalog or load_catalog()
    manifest = load_manifest(site)
    problems, used, count = [], set(), 0
    for name in PAGE_FILES:
        if not (site / name).exists():
            problems.append(f"page file {name} missing")
    seen = set()
    for release in manifest["releases"]:
        series, build = release["series"], release["build"]
        if (series, build) in seen:
            problems.append(f"{series} build {build} listed twice")
        seen.add((series, build))
        for device_id, entry in release["boards"].items():
            where = f"{series} build {build} {device_id}"
            device = catalog["devices"].get(device_id)
            if not device:
                problems.append(f"{where}: not a device in devices.json")
                continue
            if device.get("series") != series:
                problems.append(f"{where}: the device's series is {device.get('series')}")
            files = entry["update"] + entry["fresh"]
            if not any(f["what"] == "app" for f in entry["update"]):
                problems.append(f"{where}: Update has no app")
            parts = [f for f in entry["fresh"] if f["what"] == "partitions"]
            if not parts or parts[0]["md5"] != entry["partitionTable"]["md5"] or parts[0]["size"] != entry["partitionTable"]["size"]:
                problems.append(f"{where}: partitionTable doesn't match the partitions file")
            for file in files + ([entry["ota"]] if entry.get("ota") else []):
                path = site / file["path"]
                if not file["path"].startswith(f"firmware/{series}/{build}/"):
                    problems.append(f"{where}: {file['path']} is outside firmware/{series}/{build}/")
                if not path.exists():
                    problems.append(f"{where}: {file['path']} missing")
                    continue
                used.add(path.resolve())
                data = path.read_bytes()
                if len(data) != file["size"] or hashlib.sha256(data).hexdigest() != file["sha256"] \
                        or ("md5" in file and hashlib.md5(data).hexdigest() != file["md5"]):
                    problems.append(f"{where}: {file['path']} doesn't match its size or hashes")
                count += 1
    if (site / "firmware").exists():
        for path in (site / "firmware").rglob("*"):
            if path.is_file() and path.resolve() not in used:
                problems.append(f"{path.relative_to(site)} is not in releases.json")
    if not quiet:
        say(f"Checked {count} file entries in {len(manifest['releases'])} releases: "
            + ("all present and matching" if not problems else f"{len(problems)} problems"))
    return problems


def finish(site, catalog, built_text):
    """After a publish: copy the page, prune, verify, and say how to put it live."""
    copy_page(site)
    for line in prune(site, catalog):
        say(f"pruned {line}")
    problems = verify(site, catalog)
    for line in problems:
        say(f"  {line}")
    if problems:
        fail("the site doesn't check out; fix it before pushing")
    say(f"\n{built_text} in {site}.\nTry it: cd {site} && python3 -m http.server 8000, then http://localhost:8000 in Chrome or Edge.")
    if site == LIVE_SITE.resolve():
        say(f"Review git status in {ROOT}, then commit docs/ and any site/ changes and push main.")


def common_args(parser):
    parser.add_argument("--site", type=Path, default=DEFAULT_SITE, help=f"output directory (default {DEFAULT_SITE})")
    parser.add_argument("--notes", required=True, help="what changed, one line; shown on the page")
    parser.add_argument("--build", type=int, help="replace this build instead of adding the next one")
    parser.add_argument("--date", default=datetime.date.today().isoformat())
    parser.add_argument("--no-build", action="store_true", help="use the images already built (must be newer than the last source commit)")
    parser.add_argument("--bench", action="store_true",
                        help="a local test from the working tree: no commit recorded, red banner on the page; needs a scratch --site")
    return parser


if __name__ == "__main__":
    sys.exit("flashsite.py is a library; run one of the publish_*.py scripts")
