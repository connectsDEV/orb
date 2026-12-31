"""Verify the approved inert Kart inputs and apply the pinned diff in memory."""

import argparse
import hashlib
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
INPUTS = {
    "LICENSE": (1069, "d4e9c03e3b1fca97770e98a901fbd3e3fd36e571"),
    "scripts/kart.gd": (14199, "849e9bba789628473d9b00f902e88630a9973668"),
    "scripts/main.gd": (15374, "719e7be2fc4faa16311c9b746a5ff024cbc25510"),
    "scripts/race.gd": (21049, "a2a29f3f1c5f72d3d01b7d1e54d5866e1a0c1f78"),
}
PATCH_SHA256 = "131f5f41cfb5e895d89874ff7624ee3743f7538f1f39df761114732c238db6a3"
RACE_SHA256 = "0bf9343e995be5d6c7cc1590452e4019f713123e64bdc40fe15e2733dd7f7b85"
HUNK = re.compile(rb"^@@ -(\d+),(\d+) \+(\d+),(\d+) @@\n", re.MULTILINE)


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def apply_exact(source, diff):
    lines = source.splitlines(keepends=True)
    result = []
    at = 0
    hunks = list(HUNK.finditer(diff))
    for index, hunk in enumerate(hunks):
        old_at, old_count, new_at, new_count = map(int, hunk.groups())
        result.extend(lines[at:old_at - 1])
        require(len(result) == new_at - 1, "Patch output location mismatch")
        end = hunks[index + 1].start() if index + 1 < len(hunks) else len(diff)
        rows = diff[hunk.end():end].splitlines(keepends=True)
        old = [line[1:] for line in rows if line.startswith((b" ", b"-"))]
        new = [line[1:] for line in rows if line.startswith((b" ", b"+"))]
        at = old_at - 1 + old_count
        require(len(old) == old_count and len(new) == new_count and lines[old_at - 1:at] == old,
                "Patch preimage mismatch")
        result.extend(new)
    return b"".join(result + lines[at:])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path, help="Pinned inert input directory")
    parser.add_argument("--output", type=Path, help="Optional new directory for the two inert overlay scripts and upstream notice")
    args = parser.parse_args()
    inputs = {}
    for path, (size, blob) in INPUTS.items():
        data = (args.inputs / path).read_bytes()
        actual = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        require((len(data), actual) == (size, blob), f"Git blob mismatch: {path}")
        inputs[path] = data
        print(path, size, blob)
    require(inputs["LICENSE"] == (HERE / "LICENSE.upstream").read_bytes(), "Upstream MIT notice mismatch")
    diff = (HERE / "kart-controls.patch").read_bytes()
    require(hashlib.sha256(diff).hexdigest() == PATCH_SHA256, "Integration diff mismatch")
    race = apply_exact(inputs["scripts/race.gd"], diff)
    require(hashlib.sha256(race).hexdigest() == RACE_SHA256, "Patched race output mismatch")
    helper = (HERE / "native-input.gd").read_bytes()
    for name, data in (("kart-controls.patch", diff), ("scripts/race.gd (patched)", race), ("scripts/room_input.gd (new)", helper)):
        print(name, hashlib.sha256(data).hexdigest())
    if args.output is not None:
        args.output.mkdir()
        (args.output / "scripts").mkdir()
        (args.output / "scripts/race.gd").write_bytes(race)
        (args.output / "scripts/room_input.gd").write_bytes(helper)
        (args.output / "LICENSE").write_bytes(inputs["LICENSE"])


if __name__ == "__main__":
    main()
