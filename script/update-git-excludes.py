#!/usr/bin/env python3

"""Configure Git's local exclude file in Chromium's src/ for Electron DEPS."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess

DEFAULT_SRC_DIR = Path(os.path.abspath(__file__)).parent.parent.parent

HEADER_COMMENT = (
    b'# Electron DEPS (managed by src/electron/script/update-git-excludes.py)')

# Anchored to the root of src/.
EXCLUDE_PATTERNS = (
    b'/electron',
    b'/third_party/electron_node',
    b'/third_party/nan',
    b'/third_party/squirrel.mac',
)

# Env vars that override `git -C <repo_path>` repository discovery.
GIT_REPO_ENV_VARS = (
    'GIT_DIR',
    'GIT_COMMON_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
)


def get_exclude_path(repo_dir):
  """Resolve repo_dir's Git info/exclude path, or None if not a Git repo."""
  repo_path = Path(repo_dir)
  # Checking for .git avoids spawning Git for plain directories, and passing
  # --git-dir=.git disables upward parent-repo discovery (even when .git is an
  # empty directory) while still following worktree/submodule .git gitfiles.
  if not (repo_path / '.git').exists():
    return None
  git = shutil.which('git')
  if not git:
    return None
  env = {k: v for k, v in os.environ.items() if k not in GIT_REPO_ENV_VARS}
  try:
    output = subprocess.check_output(
        [git, '-C', str(repo_path), '--git-dir=.git', 'rev-parse',
         '--git-path', 'info/exclude'],
        env=env, stderr=subprocess.DEVNULL)
  except (subprocess.CalledProcessError, OSError):
    return None
  exclude = output.removesuffix(b'\n').removesuffix(b'\r')
  if not exclude:
    return None
  return repo_path / os.fsdecode(exclude)


def update_git_excludes(repo_dir):
  """Idempotently append missing ignore patterns to repo_dir's info/exclude."""
  exclude_path = get_exclude_path(repo_dir)
  if exclude_path is None:
    return False
  existing = exclude_path.read_bytes() if exclude_path.exists() else b''
  # Match Git's exclude parser: split only on '\n' and strip at most one
  # trailing '\r' (plus an optional leading UTF-8 BOM).
  existing_lines = {
      line.removesuffix(b'\r')
      for line in existing.removeprefix(b'\xef\xbb\xbf').split(b'\n')
  }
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
