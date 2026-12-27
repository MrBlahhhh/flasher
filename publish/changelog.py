#!/usr/bin/env python3
"""Rebuild the site's changelog.json from its git history: every release releases.json ever
listed, with its notes and the devices it carried. The publishers add each new build themselves
(flashsite.add_release); prune drops old builds from releases.json but never from the changelog.

    python3 publish/changelog.py [--site ~/work/flasher/docs]

Then commit and push the site.
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402


def git(site, *args):
    return subprocess.run(["git", "-C", str(site), *args], check=True, capture_output=True, text=True).stdout


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--site", type=Path, default=fs.DEFAULT_SITE)
    args = ap.parse_args()
    site = args.site.expanduser().resolve()
    changelog = fs.load_changelog(site)
    # A manifest in docs/ keeps only the latest build for each device. Older
    # changelog entries can include devices already pruned before the move to main.
    def record(release):
        previous = next((e for e in changelog["entries"] if
                         (e["series"], e["build"]) == (release["series"], release["build"])), None)
        fs.log_release(changelog, release)
        if previous:
            changelog["entries"][-1]["boards"] = {**previous["boards"], **changelog["entries"][-1]["boards"]}

    # Oldest commit first, so a build republished under the same number keeps its last notes.
    for commit in git(site, "log", "--reverse", "--format=%H", "--", "releases.json").split():
        try:
            manifest = json.loads(git(site, "show", f"{commit}:./releases.json"))
        except (subprocess.CalledProcessError, json.JSONDecodeError):
            continue
        for release in manifest.get("releases", []):
            if not release.get("bench"):
                record(release)
    for release in fs.load_manifest(site)["releases"]:
        if not release.get("bench"):
            record(release)
    fs.save_changelog(site, changelog)
    print(f"changelog.json: {len(changelog['entries'])} builds. Commit and push the site.")


if __name__ == "__main__":
    main()
