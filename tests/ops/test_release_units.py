"""Release unit templates must use one pinned, preflighted Python runtime."""
import contextlib
import importlib.util
import io
from pathlib import Path
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    'check_python_runtime', ROOT / 'ops/releases/check-python-runtime.py'
)
preflight = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preflight)
PYTHON = '/opt/nyatbot-python/bin/python3.12'
PREFLIGHT = '/opt/nyatbot-release-control/check-python-runtime.py'
UNITS = (
    'nyatbot-release-control.service',
    'nyatbot-release-recovery.service',
    'nyatbot.service',
)


class ReleaseUnitPythonTests(unittest.TestCase):
    def test_every_entrypoint_uses_the_pinned_interpreter_and_preflight(self):
        for name in UNITS:
            source = (ROOT / 'ops/releases' / name).read_text()
            with self.subTest(unit=name):
                self.assertIn(f'ExecStartPre={PYTHON} {PREFLIGHT}', source)
                self.assertIn(f'ExecStart={PYTHON} ', source)
                self.assertNotIn('/usr/bin/python3', source)

    def test_project_test_runtime_is_python_312(self):
        self.assertEqual(preflight.sys.version_info[:2], (3, 12))

    def test_preflight_accepts_python_312(self):
        with patch.object(preflight.sys, 'version_info', (3, 12, 0, 'final', 0)):
            self.assertEqual(preflight.main(), 0)

    def test_preflight_fails_loudly_on_version_mismatch(self):
        stderr = io.StringIO()
        with patch.object(preflight.sys, 'version_info', (3, 6, 15, 'final', 0)), \
                patch.object(preflight.sys, 'version', '3.6.15'), \
                patch.object(preflight.sys, 'executable', '/usr/bin/python3'), \
                contextlib.redirect_stderr(stderr):
            self.assertEqual(preflight.main(), 1)
        self.assertIn('expected Python 3.12', stderr.getvalue())
        self.assertIn('got 3.6.15 at /usr/bin/python3', stderr.getvalue())


if __name__ == '__main__':
    unittest.main()
