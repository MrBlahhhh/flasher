#!/usr/bin/env python3
"""Drop the builds a newer one has replaced: each device keeps only its newest build. The
publishers run this after every build they add; run it by hand after editing releases.json.

    python3 publish/prune.py [--site ~/work/flasher-pages]

Then commit and push the site. Git keeps every old image in the site's history.
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flashsite as fs  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--site", type=Path, default=fs.DEFAULT_SITE)
    args = ap.parse_args()
    site = args.site.expanduser().resolve()
    for line in fs.prune(site):
        print(line)
    left = [f"{r['series']} {r['build']}" for r in fs.load_manifest(site)["releases"]]
    print(f"Builds left: {', '.join(left) or 'none'}. Commit and push the site.")


if __name__ == "__main__":
    main()
