#!/usr/bin/env python3

"""Focused tests for update-git-excludes.py; requires Python and Git only."""

import importlib.util
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    'update_git_excludes', Path(__file__).with_name('update-git-excludes.py')
)
excludes = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(excludes)


class UpdateGitExcludesTests(unittest.TestCase):
  def setUp(self):
    # Cleanup must run after the test, not after setUp.
    temporary = tempfile.TemporaryDirectory(  # pylint: disable=consider-using-with
        prefix='electron-git-excludes-'
    )
    self.addCleanup(temporary.cleanup)
    self.root = Path(temporary.name).resolve()
    self.repo = self.root / 'src'
    self.repo.mkdir()
    self.git(self.repo, 'init', '--quiet', '--initial-branch=main')
    self.git(self.repo, 'config', 'user.name', 'Exclude test')
    self.git(self.repo, 'config', 'user.email', 'exclude@example.invalid')
    self.git(self.repo, 'config', 'commit.gpgsign', 'false')
    (self.repo / 'README.md').write_text('base\n', encoding='utf-8')
    self.git(self.repo, 'add', 'README.md')
    self.git(self.repo, 'commit', '--quiet', '--message', 'base')

  def git(self, repo, *args):
    return subprocess.check_output(
        ['git', '-C', str(repo), *args], stderr=subprocess.PIPE
    ).decode('utf-8')

  def test_idempotent_and_preserves_existing_entries(self):
    exclude_file = self.repo / '.git' / 'info' / 'exclude'
    exclude_file.write_text('# user comment\n*.local\n/electron\n', encoding='utf-8')

    self.assertTrue(excludes.update_git_excludes(self.repo))
    content = exclude_file.read_text(encoding='utf-8')
    lines = content.splitlines()
    self.assertEqual(lines[:3], ['# user comment', '*.local', '/electron'])
    for pattern in excludes.EXCLUDE_PATTERNS:
      self.assertEqual(lines.count(pattern), 1)

    # Second run is a no-op with no duplicate lines.
    self.assertFalse(excludes.update_git_excludes(self.repo))
    self.assertEqual(exclude_file.read_text(encoding='utf-8'), content)

  def test_handles_missing_trailing_newline(self):
    exclude_file = self.repo / '.git' / 'info' / 'exclude'
    exclude_file.write_bytes(b'# existing comment\n.custom-dir')

    self.assertTrue(excludes.update_git_excludes(self.repo))
    lines = exclude_file.read_text(encoding='utf-8').splitlines()
    self.assertEqual(lines[0], '# existing comment')
    self.assertEqual(lines[1], '.custom-dir')
    for pattern in excludes.EXCLUDE_PATTERNS:
      self.assertIn(pattern, lines)
    self.assertTrue(exclude_file.read_bytes().endswith(b'\n'))

  def test_creates_missing_info_directory(self):
    info_dir = self.repo / '.git' / 'info'
    if info_dir.exists():
      shutil.rmtree(info_dir)
    self.assertFalse(info_dir.exists())

    self.assertTrue(excludes.update_git_excludes(self.repo))
    exclude_file = info_dir / 'exclude'
    self.assertTrue(exclude_file.is_file())
    lines = exclude_file.read_text(encoding='utf-8').splitlines()
    for pattern in excludes.EXCLUDE_PATTERNS:
      self.assertIn(pattern, lines)

  def test_root_anchored_patterns_ignore_only_expected_paths(self):
    self.assertTrue(excludes.update_git_excludes(self.repo))

    ignored_dirs = (
        'electron',
        'third_party/electron_node',
        'third_party/nan',
        'third_party/squirrel.mac',
    )
    for rel in ignored_dirs:
      target = self.repo / rel / 'file.txt'
      target.parent.mkdir(parents=True, exist_ok=True)
      target.write_text('ignored\n', encoding='utf-8')

    # Same basenames at different locations must NOT be ignored.
    unignored_files = (
        'subdir/electron/file.txt',
        'electron_node/file.txt',
        'third_party/other/file.txt',
    )
    for rel in unignored_files:
      target = self.repo / rel
      target.parent.mkdir(parents=True, exist_ok=True)
      target.write_text('visible\n', encoding='utf-8')

    status = self.git(self.repo, 'status', '--short', '--untracked-files=all')
    reported = {line[3:] for line in status.splitlines() if line}
    self.assertEqual(reported, set(unignored_files))

  def test_git_worktree(self):
    worktree = self.root / 'src-worktree'
    self.git(self.repo, 'worktree', 'add', '--quiet', '-b', 'wt', str(worktree))
    self.assertTrue((worktree / '.git').is_file())

    self.assertTrue(excludes.update_git_excludes(worktree))
    self.assertFalse(excludes.update_git_excludes(worktree))

    for rel in (
        'electron',
        'third_party/electron_node',
        'third_party/nan',
        'third_party/squirrel.mac',
    ):
      target = worktree / rel / 'marker.txt'
      target.parent.mkdir(parents=True, exist_ok=True)
      target.write_text('ignored\n', encoding='utf-8')

    status = self.git(worktree, 'status', '--short')
    self.assertEqual(status, '')

  def test_non_git_directory_is_clean_noop(self):
    # Standalone non-git directory (e.g. extracted source tarball).
    tarball_dir = self.root / 'tarball-src'
    tarball_dir.mkdir()
    self.assertEqual(excludes.main([str(tarball_dir)]), 0)
    self.assertFalse((tarball_dir / '.git').exists())

    # Non-git directory nested inside another git repo must not modify parent.
    nested_dir = self.repo / 'nested-non-git'
    nested_dir.mkdir()
    parent_exclude = self.repo / '.git' / 'info' / 'exclude'
    before = parent_exclude.read_bytes()
    self.assertEqual(excludes.main([str(nested_dir)]), 0)
    self.assertEqual(parent_exclude.read_bytes(), before)

    # Corrupted .git file exits 0 cleanly without raising.
    corrupt_dir = self.root / 'corrupt-src'
    corrupt_dir.mkdir()
    (corrupt_dir / '.git').write_text('gitdir: /nonexistent/path\n', encoding='utf-8')
    self.assertEqual(excludes.main([str(corrupt_dir)]), 0)


if __name__ == '__main__':
  unittest.main()
