"""Check the Doppler start wrapper with a fake doppler: no network, no Docker.

Run with `python3 doppler/doppler_run_test.py`.
"""
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import unittest

WRAPPER = Path(__file__).resolve().parent / 'doppler-run.sh'
TOKEN = 'dp.st.production.not-a-real-token-0123456789'
# Refusals as a service gives them: prefixes, one exact name, one exemption.
REFUSALS = ['--refuse', 'APP_', '--refuse', 'GITHUB_', '--refuse-name', 'DATABASE_URL', '--allow', 'APP_HOSTED']

# Stands in for `doppler run`: records its own arguments (never the
# environment), adds one setting as Doppler would, and execs the command
# after `--`, as the real CLI's child is the process that receives the
# forwarded signals and whose status it returns.
FAKE_DOPPLER = '''#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_DOPPLER_ARGS"
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
FROM_DOPPLER=fetched exec "$@"
'''


class DopplerRunTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(self.root)], check=True))
        bin_dir = self.root / 'bin'
        bin_dir.mkdir()
        (bin_dir / 'doppler').write_text(FAKE_DOPPLER)
        (bin_dir / 'doppler').chmod(0o755)
        self.args = self.root / 'doppler-args'
        self.env = {'PATH': f'{bin_dir}:{os.environ["PATH"]}', 'FAKE_DOPPLER_ARGS': str(self.args),
                    'RAILWAY_ENVIRONMENT_NAME': 'production', 'DOPPLER_TOKEN': TOKEN}

    def run_wrapper(self, *command, env=None, refusals=REFUSALS):
        return subprocess.run(['sh', str(WRAPPER), *refusals, '--', *command], env=env or self.env,
                              capture_output=True, text=True, timeout=10)

    def test_without_a_token_nothing_starts(self):
        for token in [None, '']:
            with self.subTest(token=token):
                env = dict(self.env)
                if token is None:
                    del env['DOPPLER_TOKEN']
                else:
                    env['DOPPLER_TOKEN'] = token
                result = self.run_wrapper('sh', '-c', 'echo started', env=env)
                self.assertEqual(result.returncode, 1)
                self.assertIn('DOPPLER_TOKEN is required', result.stderr)
                self.assertNotIn('started', result.stdout)
                self.assertFalse(self.args.exists(), 'doppler ran without a token')

    def test_runs_the_app_under_doppler_without_the_token(self):
        result = self.run_wrapper('sh', '-c', 'echo "from=$FROM_DOPPLER token=${DOPPLER_TOKEN-unset}"')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'from=fetched token=unset')
        self.assertEqual(self.args.read_text().splitlines(),
                         ['run', '--no-fallback', '--forward-signals', '--no-check-version', '--',
                          'env', '-u', 'DOPPLER_TOKEN', 'sh', '-c',
                          'echo "from=$FROM_DOPPLER token=${DOPPLER_TOKEN-unset}"'])
        self.assertNotIn(TOKEN, result.stdout + result.stderr + self.args.read_text())

    def test_the_commands_own_arguments_are_its_own(self):
        # After `--`, a word that looks like the wrapper's option is the command's.
        result = self.run_wrapper('sh', '-c', 'printf "%s\\n" "$@"', 'x', '--refuse', 'APP_')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), ['--refuse', 'APP_'])

    def test_the_exit_status_passes_through(self):
        for status in [0, 3, 7]:
            with self.subTest(status=status):
                self.assertEqual(self.run_wrapper('sh', '-c', f'exit {status}').returncode, status)

    def test_a_signal_reaches_the_app(self):
        # The app says it is ready, then waits on stdin, which stays open. With
        # every step an exec, the process the platform signals is the app.
        app = 'trap "echo stopping; exit 42" TERM; echo ready; read -r _'
        process = subprocess.Popen(['sh', str(WRAPPER), *REFUSALS, '--', 'sh', '-c', app], env=self.env, text=True,
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            self.assertEqual(process.stdout.readline().strip(), 'ready')
            process.send_signal(signal.SIGTERM)
            self.assertEqual(process.wait(timeout=10), 42)
            self.assertEqual(process.stdout.read().strip(), 'stopping')
        finally:
            # Reap before closing the pipes, whatever failed above, without
            # letting cleanup hide that failure.
            if process.poll() is None:
                process.kill()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    pass
            for stream in (process.stdin, process.stdout, process.stderr):
                try:
                    stream.close()
                except OSError:
                    pass

    def test_a_setting_left_on_the_platform_is_refused_by_name(self):
        for name in ['APP_CONFIG_JSON', 'APP_KEY', 'APP_HOSTED_EXTRA', 'GITHUB_TOKEN', 'GITHUB_APP_PRIVATE_KEY',
                     'DATABASE_URL']:
            with self.subTest(name=name):
                value = 'railway-copy-of-a-secret-value'
                result = self.run_wrapper('sh', '-c', 'echo started', env=dict(self.env, **{name: value}))
                self.assertEqual(result.returncode, 1)
                self.assertIn(name, result.stderr)
                self.assertNotIn(value, result.stderr + result.stdout)
                self.assertFalse(self.args.exists(), 'doppler ran beside a platform copy')

    def test_every_copy_is_named_at_once_in_order(self):
        env = dict(self.env, GITHUB_TOKEN='y', APP_KEY='x', DATABASE_URL='z', APP_HOSTED='1')
        result = self.run_wrapper('true', env=env)
        self.assertEqual(result.returncode, 1)
        self.assertIn('Railway sets APP_KEY DATABASE_URL GITHUB_TOKEN beside DOPPLER_TOKEN', result.stderr)

    def test_an_exact_name_is_not_a_prefix(self):
        result = self.run_wrapper('true', env=dict(self.env, DATABASE_URL_POOL='x', DATABASE='y'))
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_line_inside_a_value_is_not_a_setting(self):
        # Only names count: a multi-line value whose later lines look like
        # assignments is one variable, and not a refused one.
        value = 'first line\nAPP_X=inside\nDATABASE_URL=inside'
        result = self.run_wrapper('sh', '-c', 'echo started', env=dict(self.env, RAILWAY_NOTE=value))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'started')

    def test_platform_and_image_settings_are_not_copies(self):
        env = dict(self.env, RAILWAY_PRIVATE_DOMAIN='app.railway.internal', RAILWAY_SERVICE_NAME='app',
                   APP_HOSTED='1', HOME='/data', PORT='8080', NODE_ENV='production')
        self.assertEqual(self.run_wrapper('true', env=env).returncode, 0)

    def test_bad_usage_starts_nothing(self):
        for refusals, command in [
            ([], ['true']),                                   # no refusal at all
            (['--allow', 'APP_HOSTED'], ['true']),            # an exemption is not a refusal
            (['--refuse'], ['true']),                         # an option without its value
            (['--refuse', 'app_'], ['true']),                 # not a variable name
            (['--refuse', '1APP_'], ['true']),
            (['--refuse', 'APP_;rm'], ['true']),
            (['--refuse', ''], ['true']),
            (['--bogus', 'APP_'], ['true']),
            (REFUSALS, []),                                    # no command
        ]:
            with self.subTest(refusals=refusals, command=command):
                result = subprocess.run(['sh', str(WRAPPER), *refusals, '--', *command], env=self.env,
                                        capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 2)
                self.assertIn('usage: doppler-run', result.stderr)
                self.assertFalse(self.args.exists(), 'doppler ran on bad usage')
        result = subprocess.run(['sh', str(WRAPPER), 'true'], env=self.env, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 2, 'a command with no `--` before it')


if __name__ == '__main__':
    unittest.main()
