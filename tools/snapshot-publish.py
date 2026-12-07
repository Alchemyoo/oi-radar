#!/usr/bin/env python3
"""Publish only offline outputs from a dirty checkout, without rebasing live data.

Each attempt builds and tests a disposable worktree at the latest origin/main.
Only non-fast-forward rejection is retried; generated data is never recollected.
The caller's checkout/index are untouched. Concurrent offline output changes
are rejected rather than silently replacing another validator's results.
"""
import argparse
from pathlib import Path
import subprocess
import sys
import tempfile

SNAPSHOTS = ('multi-oi-snapshot.json', 'validation.json', 'meta-label-model.json')
CANDIDATE_SNAPSHOTS = ('multi-oi-snapshot.json', 'validation.json', 'meta-label-candidate.json')
ZIP = 'oi-radar-deploy.zip'
MESSAGE = 'chore: refresh offline validation and multi-venue OI'
PROVENANCE = {'offline-validator.py', 'multi-oi-collector.py', 'requirements.txt',
              'index.html', 'tools/offline-candidate.py', '.github/workflows/offline-validation.yml'}


def provenance_input(name):
    # Conservatively include runtime JS (also newly added scoring/model code),
    # but not tests. Live JSON snapshots and the derived ZIP may advance freely.
    return name in PROVENANCE or (name.endswith('.js') and not name.endswith('.test.js'))


def run(args, cwd, *, check=True, capture=False):
    return subprocess.run(args, cwd=cwd, check=check, text=True,
                          stdout=subprocess.PIPE if capture else None,
                          stderr=subprocess.PIPE if capture else None)


def git(root, *args, **kwargs):
    return run(['git', *args], root, **kwargs)


def output(root, *args):
    return git(root, *args, capture=True).stdout.strip()


def validate(tree):
    run([sys.executable, 'tools/build_deploy_zip.py'], tree)
    run(['node', '--test', 'v2-realtime.test.js', 'v3-credibility.test.js',
         'v4-offline.test.js'], tree)
    tests = sorted(p.name for p in tree.glob('*.test.js'))
    if not tests:
        raise RuntimeError('Full regression suite is missing')
    run(['node', '--test', *tests], tree)
    run([sys.executable, 'tools/build_deploy_zip.py', '--verify-only'], tree)


def publish(root, attempts, candidate_only=False):
    root = Path(output(root, 'rev-parse', '--show-toplevel'))
    base = output(root, 'rev-parse', 'HEAD')
    names = CANDIDATE_SNAPSHOTS if candidate_only else SNAPSHOTS
    # Save bytes, not a stale ZIP or the whole checkout (which contains live data).
    snapshots = {name: (root / name).read_bytes() for name in names}
    for attempt in range(1, attempts + 1):
        git(root, 'fetch', '--no-tags', 'origin', 'main')
        latest = output(root, 'rev-parse', 'FETCH_HEAD')
        changed = output(root, 'diff', '--name-only', base, latest).splitlines()
        stale_inputs = [name for name in changed if provenance_input(name)
                        or (candidate_only and name == 'meta-label-model.json')]
        if stale_inputs:
            raise RuntimeError('Generated-output provenance changed: ' + ', '.join(stale_inputs)
                               + '; rerun collectors and validation on latest main')
        # Do not overwrite a concurrent run's offline output, even on a retry.
        if set(changed).intersection(names):
            raise RuntimeError('Concurrent offline snapshot update; rerun validation on latest main')
        with tempfile.TemporaryDirectory(prefix='snapshot-publish-') as temp:
            tree = Path(temp) / 'tree'
            git(root, 'worktree', 'add', '--detach', str(tree), latest)
            try:
                for name, data in snapshots.items():
                    target = tree / name
                    if target.is_symlink():
                        raise RuntimeError(f'Refusing snapshot symlink: {name}')
                    target.write_bytes(data)
                validate(tree)
                git(tree, 'add', '--', *names, ZIP)
                # The builder normalizes LF; never silently drop other changes.
                if output(tree, 'diff', '--name-only'):
                    raise RuntimeError('Build changed files outside the snapshot allowlist')
                unchanged = git(tree, 'diff', '--cached', '--quiet', check=False)
                if unchanged.returncode == 0:
                    print('Snapshots unchanged; no commit needed.', flush=True)
                    return
                if unchanged.returncode != 1:
                    raise RuntimeError('Unable to inspect staged snapshot changes')
                git(tree, '-c', 'user.name=oi-radar-validator[bot]',
                    '-c', 'user.email=oi-radar-validator[bot]@users.noreply.github.com',
                    'commit', '-m', MESSAGE)
                result = git(tree, 'push', '--porcelain', 'origin', 'HEAD:refs/heads/main',
                             check=False, capture=True)
                print(result.stdout, end='', flush=True)
                print(result.stderr, end='', file=sys.stderr, flush=True)
                if result.returncode == 0:
                    return
                rejected = any('[rejected]' in line and
                               ('non-fast-forward' in line or 'fetch first' in line)
                               for line in result.stdout.splitlines())
                if not rejected:
                    raise RuntimeError('Snapshot push failed (not a concurrency rejection)')
                if attempt == attempts:
                    raise RuntimeError(f'Snapshot push rejected after {attempts} attempts; rerun workflow')
                print(f'Main advanced; rebuilding and revalidating (attempt {attempt + 1}/{attempts}).',
                      flush=True)
            finally:
                git(root, 'worktree', 'remove', '--force', str(tree))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--attempts', type=int, default=3)
    parser.add_argument('--candidate-only', action='store_true',
                        help='Publish candidate model, never production model weights')
    args = parser.parse_args()
    if not 1 <= args.attempts <= 5:
        parser.error('--attempts must be between 1 and 5')
    try:
        publish(Path.cwd(), args.attempts, args.candidate_only)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f'Snapshot publication failed: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
