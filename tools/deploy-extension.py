#!/usr/bin/env python3
"""Deploy a patched build into the folder the browsers load it from.

Every profile that loaded the fork with "Load unpacked" points at the same folder
(extension-patched/), so one deploy reaches all of them. Builds made with a self-update hook
(apply-patches-1.0.112.py) notice the new ccb-build-id.txt within about 30 seconds and reload
themselves. Older builds need a manual reload on chrome://extensions once.

Order matters: all files are copied first, ccb-build-id.txt last and atomically, so a worker that
reloads on the new id never sees a half-copied folder. Old files are kept (a running worker may
still import them) until --prune, which is a separate, later step.

Dry run by default. Nothing in the destination changes without --apply.

    python3 tools/deploy-extension.py tmp/ext-1.0.112            # show what would happen
    python3 tools/deploy-extension.py tmp/ext-1.0.112 --apply    # back up, copy, write id last
    python3 tools/deploy-extension.py tmp/ext-1.0.112 --prune    # later: drop files the build no longer has
"""
import argparse
import json
import os
import shutil
import sys
from pathlib import Path

ID_FILE = "ccb-build-id.txt"
HERE = Path(__file__).resolve().parent.parent


def files(root: Path) -> set[str]:
    return {str(p.relative_to(root)) for p in root.rglob("*") if p.is_file()}


def version(root: Path) -> str:
    try:
        return json.loads((root / "manifest.json").read_text()).get("version", "?")
    except Exception:
        return "?"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("build", type=Path, help="built extension folder (output of apply-patches)")
    ap.add_argument("--dest", type=Path, default=HERE / "extension-patched")
    ap.add_argument("--apply", action="store_true", help="actually copy (default: dry run)")
    ap.add_argument("--prune", action="store_true",
                    help="delete files in the destination that the build no longer has (do this only after "
                         "the browsers run the new build)")
    ap.add_argument("--no-backup", action="store_true")
    a = ap.parse_args()

    build, dest = a.build.resolve(), a.dest.resolve()
    if not (build / "manifest.json").is_file():
        sys.exit(f"{build} has no manifest.json")
    if not (build / ID_FILE).is_file():
        sys.exit(f"{build} has no {ID_FILE}: build it with a script that writes one")
    if build == dest or build in dest.parents or dest in build.parents:
        sys.exit("build and destination must not overlap")
    if not (dest / "manifest.json").is_file():
        sys.exit(f"{dest} is not an extension folder (no manifest.json)")

    new_id = (build / ID_FILE).read_text().strip()
    old_id = (dest / ID_FILE).read_text().strip() if (dest / ID_FILE).is_file() else "noid"
    src_files, dst_files = files(build), files(dest)
    stale = sorted(dst_files - src_files - {ID_FILE})
    print(f"build  {build}  version {version(build)}  id {new_id}")
    print(f"dest   {dest}  version {version(dest)}  id {old_id}")
    print(f"files  {len(src_files)} in build, {len(stale)} only in dest (kept unless --prune)")

    if a.prune:
        if not a.apply:
            print(f"dry run: would delete {len(stale)} files:")
            for f in stale[:20]:
                print("  -", f)
            return
        for f in stale:
            (dest / f).unlink()
        for d in sorted((p for p in dest.rglob("*") if p.is_dir()), reverse=True):
            if not any(d.iterdir()):
                d.rmdir()
        print(f"pruned {len(stale)} files")
        return

    if not a.apply:
        print("dry run: nothing changed. Add --apply to deploy.")
        return

    if not a.no_backup:
        backup = HERE / "tmp" / f"extension-patched-{version(dest)}-{old_id}"
        if backup.exists():
            print(f"backup exists: {backup}")
        else:
            shutil.copytree(dest, backup)
            print(f"backup: {backup}")

    for rel in sorted(src_files - {ID_FILE}):
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(build / rel, target)
    tmp = dest / (ID_FILE + ".tmp")
    shutil.copy2(build / ID_FILE, tmp)
    os.replace(tmp, dest / ID_FILE)   # atomic, and last
    print(f"deployed {len(src_files)} files; {ID_FILE} written last ({new_id})")


if __name__ == "__main__":
    main()
