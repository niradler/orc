from pathlib import Path
lines = [l.rstrip() for l in Path("/app/RELEASE_NOTES.md").read_text().strip().splitlines() if l.strip()]
assert lines[0] == "# Release v2.4.0", lines[0]
assert "### Added" in lines and "### Fixed" in lines, lines
added = lines[lines.index("### Added") + 1]
fixed = lines[lines.index("### Fixed") + 1]
assert added.startswith("- ") and added.endswith("[ORC-12]"), added
assert fixed.startswith("- ") and fixed.endswith("[ORC-7]"), fixed
assert lines[-1] == "Signed-off-by: release-bot", lines[-1]
