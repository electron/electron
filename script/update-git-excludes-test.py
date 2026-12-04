#!/usr/bin/env python3

"""Focused tests for update-git-excludes.py; requires Python and Git only."""

import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    'update_git_excludes', Path(__file__).with_name('update-git-excludes.py'))
excludes = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(excludes)

LINES = (excludes.HEADER_COMMENT, *excludes.EXCLUDE_PATTERNS)
BLOCK = b''.join(line + b'\n' for line in LINES)
DEPS_FILES = ('electron/file.txt', 'third_party/electron_node/file.txt',
              'third_party/nan/file.txt', 'third_party/squirrel.mac/file.txt')


def touch(root, paths):
  for path in paths:
    (root / path).parent.mkdir(parents=True, exist_ok=True)
    (root / path).touch()


class UpdateGitExcludesTests(unittest.TestCase):
  def setUp(self):
    # Cleanup must run after the test, not after setUp.
    temporary = tempfile.TemporaryDirectory(  # pylint: disable=consider-using-with
        prefix='electron-git-excludes-')
    self.addCleanup(temporary.cleanup)
    self.root = Path(temporary.name).resolve()
    self.repo = self.root / 'src'
    self.repo.mkdir()
    self.exclude = self.repo / '.git' / 'info' / 'exclude'
    self.git(self.repo, 'init', '--quiet', '--initial-branch=main')

  def git(self, repo, *args):
    git = shutil.which('git')
    self.assertIsNotNone(git, 'git executable not found on PATH')
    stripped = (
        *excludes.GIT_REPO_ENV_VARS,
        'XDG_CONFIG_HOME',
        'GIT_CONFIG_PARAMETERS',
        'GIT_CONFIG_COUNT',
    )
    env = {k: v for k, v in os.environ.items() if k not in stripped}
    env['HOME'] = str(self.root)
    env['GIT_CONFIG_GLOBAL'] = os.devnull
    env['GIT_CONFIG_NOSYSTEM'] = '1'
    return subprocess.check_output(
        [git, '-C', str(repo), *args], env=env, stderr=subprocess.PIPE
    ).decode('utf-8')

  def test_idempotent_and_preserves_existing_entries(self):
    user = b'# user comment\n*.local\n/electron\n'
    self.exclude.write_bytes(user)
    expected = user + b''.join(
        line + b'\n' for line in LINES if line != b'/electron')
    self.assertTrue(excludes.update_git_excludes(self.repo))
    self.assertEqual(self.exclude.read_bytes(), expected)
    self.assertFalse(excludes.update_git_excludes(self.repo))
    self.assertEqual(self.exclude.read_bytes(), expected)

  def test_handles_missing_trailing_newline(self):
    self.exclude.write_bytes(b'# existing comment\n.custom-dir')
    self.assertTrue(excludes.update_git_excludes(self.repo))
    self.assertEqual(self.exclude.read_bytes(),
                     b'# existing comment\n.custom-dir\n' + BLOCK)

  def test_lone_cr_is_not_a_line_end(self):
    self.exclude.write_bytes(b'.custom-dir\r')
    self.assertTrue(excludes.update_git_excludes(self.repo))
    touch(self.repo, ['.custom-dir/a'])
    self.assertEqual(self.git(self.repo, 'status', '--porcelain'), '')

  def test_embedded_cr_does_not_split_lines(self):
    # Embedded or doubled CR does not split a line in Git's exclude parser.
    touch(self.repo, DEPS_FILES)
    for content in (b'# comment\r/electron\n', b'/electron\r\r\n'):
      self.exclude.write_bytes(content)
      self.assertTrue(excludes.update_git_excludes(self.repo))
      self.assertEqual(self.git(self.repo, 'status', '--porcelain'), '')

  def test_creates_missing_info_directory(self):
    shutil.rmtree(self.exclude.parent, ignore_errors=True)
    self.assertTrue(excludes.update_git_excludes(self.repo))
    self.assertEqual(self.exclude.read_bytes(), BLOCK)

  def test_root_anchored_patterns_ignore_only_expected_paths(self):
    self.assertTrue(excludes.update_git_excludes(self.repo))
    # Same basenames at different locations must NOT be ignored.
    visible = ('subdir/electron/file.txt', 'electron_node/file.txt',
               'third_party/other/file.txt')
    touch(self.repo, DEPS_FILES + visible)
    status = self.git(
        self.repo, 'status', '--porcelain', '--untracked-files=all')
    self.assertEqual({line[3:] for line in status.splitlines()}, set(visible))

  def test_git_worktree(self):
    self.git(
        self.repo, '-c', 'user.name=Exclude test',
        '-c', 'user.email=exclude@example.invalid',
        '-c', 'commit.gpgsign=false',
        'commit', '--quiet', '--allow-empty', '-m', 'base')
    worktree = self.root / 'src-worktree'
    self.git(self.repo, 'worktree', 'add', '--quiet', '-b', 'wt', str(worktree))
    self.assertTrue((worktree / '.git').is_file())
    self.assertTrue(excludes.update_git_excludes(worktree))
    self.assertFalse(excludes.update_git_excludes(worktree))
    touch(worktree, DEPS_FILES)
    self.assertEqual(self.git(worktree, 'status', '--porcelain'), '')

  def test_ignores_ambient_git_dir_env(self):
    other = self.root / 'other'
    other.mkdir()
    self.git(other, 'init', '--quiet', '--initial-branch=main')
    other_exclude = other / '.git' / 'info' / 'exclude'
    other_before = other_exclude.read_bytes()
    with mock.patch.dict(os.environ, {
        'GIT_DIR': str(other / '.git'),
        'GIT_COMMON_DIR': str(other / '.git'),
        'GIT_WORK_TREE': str(other),
    }):
      self.assertTrue(excludes.update_git_excludes(self.repo))
    self.assertEqual(other_exclude.read_bytes(), other_before)
    touch(self.repo, DEPS_FILES)
    self.assertEqual(self.git(self.repo, 'status', '--porcelain'), '')

  def test_non_git_directory_is_clean_noop(self):
    # Standalone non-git directory (e.g. extracted source tarball).
    tarball_dir = self.root / 'tarball-src'
    tarball_dir.mkdir()
    self.assertFalse(excludes.update_git_excludes(tarball_dir))
    self.assertFalse((tarball_dir / '.git').exists())

    # Non-git directory nested inside another git repo must not modify parent,
    # even when it contains an empty .git directory.
    nested_dir = self.repo / 'nested-non-git'
    nested_dir.mkdir()
    before = self.exclude.read_bytes()
    self.assertFalse(excludes.update_git_excludes(nested_dir))
    self.assertEqual(self.exclude.read_bytes(), before)

    (nested_dir / '.git').mkdir()
    self.assertFalse(excludes.update_git_excludes(nested_dir))
    self.assertEqual(self.exclude.read_bytes(), before)

    # Corrupted .git file is a no-op rather than an error.
    corrupt_dir = self.root / 'corrupt-src'
    corrupt_dir.mkdir()
    (corrupt_dir / '.git').write_text('gitdir: /nonexistent\n', encoding='utf-8')
    self.assertFalse(excludes.update_git_excludes(corrupt_dir))


if __name__ == '__main__':
  unittest.main()
