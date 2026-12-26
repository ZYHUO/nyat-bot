#!/usr/bin/env python3
"""Fail closed unless the release entrypoints run on the pinned Python runtime."""
import sys


EXPECTED_VERSION = (3, 12)


def main() -> int:
    actual = sys.version_info[:2]
    if actual != EXPECTED_VERSION:
        expected = '.'.join(map(str, EXPECTED_VERSION))
        print(
            f'pinned_python_runtime_mismatch: expected Python {expected}, '
            f'got {sys.version.split()[0]} at {sys.executable}',
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
