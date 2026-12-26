"""Build dist/yt-summarize-<version>.zip and its SHA-256 file from the tracked files in src/."""

import argparse
import hashlib
import json
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TIMESTAMP = (1980, 1, 1, 0, 0, 0)  # fixed, so the same source always gives the same zip


def read_version():
    return json.loads((ROOT / "src/extension/manifest.json").read_text("utf-8"))["version"]


def shipped_files():
    """Return {path in the zip: file}. Only tracked files ship, so local leftovers can't leak into a release."""
    listing = subprocess.run(
        ["git", "ls-files", "-z", "src"],  # noqa: S607 - git is on PATH wherever this repository is cloned
        cwd=ROOT,
        capture_output=True,
        check=True,
        text=True,
        encoding="utf-8",
    ).stdout
    files = {name.removeprefix("src/"): ROOT / name for name in listing.split("\0") if name}
    return files | {name: ROOT / name for name in ("LICENSE", "README.md")}


def build(out):
    name = f"yt-summarize-{read_version()}"
    out.mkdir(parents=True, exist_ok=True)
    archive = out / f"{name}.zip"
    with zipfile.ZipFile(archive, "w") as z:
        for path, file in sorted(shipped_files().items()):
            info = zipfile.ZipInfo(f"{name}/{path}", TIMESTAMP)
            z.writestr(info, file.read_bytes(), zipfile.ZIP_DEFLATED)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    (out / f"{archive.name}.sha256").write_text(f"{digest}  {archive.name}\n", "utf-8", newline="\n")
    return archive


def main(args=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", help="stop unless this release tag matches the version in manifest.json")
    parser.add_argument("--out", type=Path, default=ROOT / "dist")
    options = parser.parse_args(args)
    if options.tag and options.tag != f"v{read_version()}":
        sys.exit(f"Tag {options.tag} doesn't match version {read_version()} in src/extension/manifest.json.")
    print(build(options.out))


if __name__ == "__main__":
    main()
