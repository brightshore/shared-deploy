"""Check the Doppler CLI pin (install-cli.sh) with a fake curl and wget: no network.

The download itself is proven where it runs, in each image's build, which
fails on a checksum that does not match. Run with
`python3 doppler/install_cli_test.py`.
"""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parent / 'install-cli.sh'
RELEASES = 'https://github.com/DopplerHQ/cli/releases/download/'

# Stands in for curl -fsSLo FILE URL and wget -qO FILE URL: records its
# arguments and writes a tarball that is not the pinned release.
FAKE = '''#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_ARGS"
while [ "$#" -gt 1 ]; do
  case "$1" in -fsSLo|-qO) out=$2; shift 2 ;; *) shift ;; esac
done
printf 'not the Doppler CLI' > "$out"
'''


class InstallCliTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(self.root))
        self.tmp = self.root / 'tmp'
        self.tmp.mkdir()
        self.args = self.root / 'args'
        # A PATH of its own: the tools the script needs, and a fake of
        # whichever downloader the test asks for.
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        for tool in ['sh', 'mktemp', 'rm', 'sha256sum', 'tar', 'install', 'printf', 'cat']:
            found = shutil.which(tool)
            if found:
                (self.bin / tool).symlink_to(found)

    def run_script(self, *args, downloader='curl'):
        if downloader:
            fake = self.bin / downloader
            fake.write_text(FAKE)
            fake.chmod(0o755)
        env = {'PATH': str(self.bin), 'TMPDIR': str(self.tmp), 'FAKE_ARGS': str(self.args)}
        return subprocess.run(['sh', str(SCRIPT), *args], capture_output=True, text=True, timeout=10, env=env)

    def version(self):
        return re.search(r'^version=(\S+)$', SCRIPT.read_text(), re.M).group(1)

    def test_the_pin_is_one_release_with_a_sha256_per_architecture(self):
        self.assertRegex(self.version(), r'^\d+\.\d+\.\d+$')
        sums = dict(re.findall(r'^\s+(amd64|arm64)\) sum=(\S+) ;;$', SCRIPT.read_text(), re.M))
        self.assertEqual(set(sums), {'amd64', 'arm64'})
        for arch, value in sums.items():
            self.assertRegex(value, r'^[0-9a-f]{64}$', arch)
        self.assertNotEqual(sums['amd64'], sums['arm64'])

    def test_version_prints_the_pin(self):
        result = self.run_script('--version', downloader=None)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, self.version() + '\n')

    def test_a_download_that_is_not_the_pinned_release_installs_nothing(self):
        dest = self.root / 'out' / 'doppler'
        for downloader in ['curl', 'wget']:
            with self.subTest(downloader=downloader):
                for other in ['curl', 'wget']:
                    (self.bin / other).unlink(missing_ok=True)
                result = self.run_script('arm64', str(dest), downloader=downloader)
                self.assertEqual(result.returncode, 1)
                self.assertIn('does not match its pinned SHA-256; nothing installed', result.stderr)
                self.assertFalse(dest.exists())
                # The release asked for, by that downloader.
                args = self.args.read_text().split('\n')
                version = self.version()
                self.assertIn(f'{RELEASES}{version}/doppler_{version}_linux_arm64.tar.gz', args)
                self.assertIn('-fsSLo' if downloader == 'curl' else '-qO', args)
                # Its temporary directory is gone.
                self.assertEqual(list(self.tmp.iterdir()), [])

    def test_an_architecture_without_a_pin_downloads_nothing(self):
        for arch in ['386', 'riscv64', '', 'arm64; rm -rf /']:
            with self.subTest(arch=arch):
                result = self.run_script(arch, str(self.root / 'doppler'))
                self.assertEqual(result.returncode, 1)
                self.assertIn('no Doppler CLI pinned for', result.stderr)
                self.assertFalse(self.args.exists())

    def test_no_downloader_says_so(self):
        result = self.run_script('amd64', str(self.root / 'doppler'), downloader=None)
        self.assertEqual(result.returncode, 1)
        self.assertIn('neither curl nor wget', result.stderr)

    def test_bad_usage_starts_nothing(self):
        for args in [[], ['amd64'], ['amd64', 'a', 'b'], ['--version', 'x']]:
            with self.subTest(args=args):
                self.assertEqual(self.run_script(*args).returncode, 2)
                self.assertFalse(self.args.exists())


if __name__ == '__main__':
    unittest.main()
