#!/usr/bin/env python3

"""Configure Git's local exclude file in Chromium's src/ for Electron DEPS."""

import argparse
import os
from pathlib import Path
import subprocess
import sys

DEFAULT_SRC_DIR = Path(__file__).resolve().parent.parent.parent

HEADER_COMMENT = (
    '# Electron DEPS (managed by src/electron/script/update-git-excludes.py)'
)

# Patterns are anchored to the root of src/ (unlike third_party/.gitignore).
EXCLUDE_PATTERNS = (
    '/electron',
    '/third_party/electron_node',
    '/third_party/nan',
    '/third_party/squirrel.mac',
)


def get_exclude_path(repo_dir):
  """Resolve repo_dir's Git info/exclude path, or None if not a Git repo."""
  repo_path = Path(repo_dir)
  # Checking for .git prevents walking up into an unrelated parent Git repo
  # (e.g. a source tarball extracted inside another checkout). Both normal
  # checkouts (.git directory) and worktrees/submodules (.git file) have it.
  if not (repo_path / '.git').exists():
    return None
  try:
    raw = os.fsdecode(
        subprocess.check_output(
            [
                'git',
                '--no-optional-locks',
                '-C',
                str(repo_path),
                'rev-parse',
                '--git-path',
                'info/exclude',
            ],
            stderr=subprocess.DEVNULL,
        )
    ).rstrip('\r\n')
  except (subprocess.CalledProcessError, FileNotFoundError):
    return None
  if not raw:
    return None
  return repo_path / raw


def update_git_excludes(repo_dir, patterns=EXCLUDE_PATTERNS):
  """Idempotently append missing ignore patterns to repo_dir's info/exclude."""
  exclude_path = get_exclude_path(repo_dir)
  if exclude_path is None:
    return False

  existing_bytes = exclude_path.read_bytes() if exclude_path.exists() else b''
  existing_lines = set(existing_bytes.splitlines())
  missing = [
      pattern.encode('utf-8')
      for pattern in patterns
      if pattern.encode('utf-8') not in existing_lines
  ]
  if not missing:
    return False

  os.makedirs(exclude_path.parent, exist_ok=True)
  lines_to_add = []
  header_bytes = HEADER_COMMENT.encode('utf-8')
  if header_bytes not in existing_lines:
    lines_to_add.append(header_bytes)
  lines_to_add.extend(missing)

  prefix = (
      b'\n'
      if existing_bytes and not existing_bytes.endswith((b'\n', b'\r'))
      else b''
  )
  with open(exclude_path, 'ab') as exclude_file:
    exclude_file.write(prefix + b'\n'.join(lines_to_add) + b'\n')
  return True


def parse_args(argv=None):
  parser = argparse.ArgumentParser(
      description="Add Electron DEPS paths to Chromium's Git info/exclude file."
  )
  parser.add_argument(
      'repo',
      nargs='?',
      default=str(DEFAULT_SRC_DIR),
      help='Path to the Chromium src/ checkout (default: %(default)s)',
  )
  return parser.parse_args(argv)


def main(argv=None):
  args = parse_args(argv)
  update_git_excludes(args.repo)
  return 0


if __name__ == '__main__':
  sys.exit(main())
