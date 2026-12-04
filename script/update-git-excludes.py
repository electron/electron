#!/usr/bin/env python3

"""Configure Git's local exclude file in Chromium's src/ for Electron DEPS."""

import argparse
import os
from pathlib import Path
import subprocess

DEFAULT_SRC_DIR = Path(__file__).resolve().parent.parent.parent

HEADER_COMMENT = (
    b'# Electron DEPS (managed by src/electron/script/update-git-excludes.py)')

# Anchored to the root of src/.
EXCLUDE_PATTERNS = (
    b'/electron',
    b'/third_party/electron_node',
    b'/third_party/nan',
    b'/third_party/squirrel.mac',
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
    path = subprocess.check_output(
        ['git', '-C', str(repo_path), 'rev-parse', '--git-path',
         'info/exclude'], stderr=subprocess.DEVNULL)
  except (subprocess.CalledProcessError, FileNotFoundError):
    return None
  return repo_path / os.fsdecode(path.rstrip(b'\r\n'))


def update_git_excludes(repo_dir):
  """Idempotently append missing ignore patterns to repo_dir's info/exclude."""
  exclude_path = get_exclude_path(repo_dir)
  if exclude_path is None:
    return False
  existing = exclude_path.read_bytes() if exclude_path.exists() else b''
  existing_lines = set(existing.splitlines())
  lines = [p for p in EXCLUDE_PATTERNS if p not in existing_lines]
  if not lines:
    return False
  if HEADER_COMMENT not in existing_lines:
    lines.insert(0, HEADER_COMMENT)
  # Git ends lines only at '\n', so a trailing lone '\r' still needs one.
  prefix = b'\n' if existing and not existing.endswith(b'\n') else b''
  exclude_path.parent.mkdir(parents=True, exist_ok=True)
  with open(exclude_path, 'ab') as exclude_file:
    exclude_file.write(prefix + b'\n'.join(lines) + b'\n')
  return True


def main():
  parser = argparse.ArgumentParser(
      description="Add Electron DEPS paths to Chromium's Git info/exclude file.")
  parser.add_argument(
      'repo', nargs='?', default=DEFAULT_SRC_DIR,
      help='Path to the Chromium src/ checkout (default: %(default)s)')
  update_git_excludes(parser.parse_args().repo)


if __name__ == '__main__':
  main()
