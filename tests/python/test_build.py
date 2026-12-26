import hashlib
import json
import re
import tomllib
import zipfile

import pytest

import build


def test_release_zip_holds_everything_an_install_needs(tmp_path, capsys):
    build.main(["--out", str(tmp_path), "--tag", f"v{build.read_version()}"])
    archive = tmp_path / f"yt-summarize-{build.read_version()}.zip"
    assert capsys.readouterr().out.strip() == str(archive)
    with zipfile.ZipFile(archive) as z:
        z.extractall(tmp_path)
    root = tmp_path / archive.stem
    shipped = {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}
    # install.ps1 looks for these beside itself.
    assert {"install.ps1", "helper/host.py", "helper/summary_rules.md", "README.md", "LICENSE"} <= shipped
    assert not [name for name in shipped if "test" in name or "__pycache__" in name]
    manifest = json.loads((root / "extension/manifest.json").read_text("utf-8"))
    linked = {
        manifest["background"]["service_worker"],
        manifest["side_panel"]["default_path"],
        *manifest["icons"].values(),
    }
    assert {f"extension/{name}" for name in linked} <= shipped


def test_checksum_matches_and_builds_are_repeatable(tmp_path):
    first, second = build.build(tmp_path / "a"), build.build(tmp_path / "b")
    assert first.read_bytes() == second.read_bytes()
    checksum = first.with_name(f"{first.name}.sha256").read_text("utf-8")
    assert checksum == f"{hashlib.sha256(first.read_bytes()).hexdigest()}  {first.name}\n"


def test_a_tag_for_another_version_stops_the_build(tmp_path):
    with pytest.raises(SystemExit, match=r"v9\.9\.9 doesn't match"):
        build.main(["--out", str(tmp_path), "--tag", "v9.9.9"])
    assert not list(tmp_path.iterdir())


def test_users_and_developers_install_the_same_dependencies():
    script = (build.ROOT / "src/helper/host.py").read_text("utf-8")
    block = re.search(r"^# /// script\n(.*?)^# ///$", script, re.DOTALL | re.MULTILINE)[1]
    inline = tomllib.loads("".join(line.removeprefix("# ") for line in block.splitlines(keepends=True)))
    project = tomllib.loads((build.ROOT / "pyproject.toml").read_text("utf-8"))["project"]
    assert inline["dependencies"] == project["dependencies"]
    assert inline["requires-python"] == project["requires-python"]
