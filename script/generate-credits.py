#!/usr/bin/env python3
"""Generate LICENSES.chromium.html with Electron's third-party dependencies.

Wraps Chromium's //tools/licenses/licenses.py so Electron's dependencies can be
registered without patching tools/licenses/licenses.py.
"""

import argparse
import html
import os
import sys

SRC_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
LICENSES_DIR = os.path.join(SRC_ROOT, 'tools', 'licenses')
sys.path.insert(0, LICENSES_DIR)

# pylint: disable=wrong-import-position,import-error
import licenses
# pylint: enable=wrong-import-position,import-error

# Third-party directories checked out by Electron's DEPS that live outside
# standard third_party/<name> discovery (e.g. under squirrel.mac/vendor/).
ELECTRON_ADDITIONAL_PATHS = (
  os.path.join('third_party', 'squirrel.mac', 'vendor', 'Mantle'),
  os.path.join('third_party', 'squirrel.mac', 'vendor', 'ReactiveObjC'),
  os.path.join('third_party', 'squirrel.mac', 'vendor', 'Sparkle'),
)

# Shipped Electron dependencies without README.chromium metadata files.
ELECTRON_SPECIAL_CASES = {
  os.path.join('third_party', 'electron_node'): {
    'Name': 'Node.js',
    'URL': 'https://github.com/nodejs/node',
    'Shipped': 'yes',
    'License': 'MIT',
    'License File': ['//third_party/electron_node/LICENSE'],
  },
  os.path.join('third_party', 'squirrel.mac'): {
    'Name': 'Squirrel',
    'URL': 'https://github.com/Squirrel/Squirrel.Mac',
    'Shipped': 'yes',
    'License': 'MIT',
    'License File': ['//third_party/squirrel.mac/LICENSE'],
  },
  os.path.join('third_party', 'squirrel.mac', 'vendor', 'Mantle'): {
    'Name': 'Mantle',
    'URL': 'https://github.com/Mantle/Mantle',
    'Shipped': 'yes',
    'License': 'MIT',
    'License File': ['//third_party/squirrel.mac/vendor/Mantle/LICENSE.md'],
  },
  os.path.join('third_party', 'squirrel.mac', 'vendor', 'ReactiveObjC'): {
    'Name': 'ReactiveObjC',
    'URL': 'https://github.com/ReactiveCocoa/ReactiveObjC',
    'Shipped': 'yes',
    'License': 'MIT',
    'License File': [
      '//third_party/squirrel.mac/vendor/ReactiveObjC/LICENSE.md',
    ],
  },
  os.path.join('third_party', 'squirrel.mac', 'vendor', 'Sparkle'): {
    'Name': 'Sparkle',
    'URL': 'https://github.com/sparkle-project/Sparkle',
    'Shipped': 'yes',
    'License': 'MIT',
    'License File': ['//third_party/squirrel.mac/vendor/Sparkle/LICENSE'],
  },
}

# Non-shipped Electron third-party directories (test-only or build stubs).
ELECTRON_PRUNE_PATHS = (
  os.path.join('third_party', 'nan'),
  os.path.join('third_party', 'squirrel.mac', 'third_party', 'llvm-libc'),
)


def _dir_has_files(path):
  if not os.path.isdir(path):
    return False
  for _, dirs, files in os.walk(path):
    if files:
      return True
    for vcs_dir in ('.git', '.svn'):
      if vcs_dir in dirs:
        dirs.remove(vcs_dir)
  return False


def _parse_credits_args(argv):
  """Extract (scan_root, output_file) when invoked with the credits command."""
  if not argv or argv[0] != 'credits':
    return None, None
  parser = argparse.ArgumentParser(add_help=False)
  parser.add_argument('--scan-root', default=SRC_ROOT)
  parser.add_argument('--target-os')
  parser.add_argument('--depfile')
  parser.add_argument('--extra-third-party-dirs')
  parser.add_argument('--extra-allowed-dirs')
  parser.add_argument('--exclude-dirs')
  parser.add_argument('--gn-out-dir')
  parser.add_argument('--gn-target')
  parser.add_argument('--exclude-build-tool-deps', action='store_true')
  parser.add_argument('--enable-warnings', action='store_true')
  parser.add_argument('--file-template')
  parser.add_argument('--entry-template')
  parser.add_argument('--reciprocal-template')
  known, remainder = parser.parse_known_args(argv[1:])
  positionals = [arg for arg in remainder if not arg.startswith('-')]
  if not positionals:
    return None, None
  return known.scan_root, positionals[-1]


def _verify_electron_credits(scan_root, output_file):
  """Verify every present Electron dependency rendered into the credits HTML."""
  with open(output_file, 'r', encoding='utf-8') as f:
    content = f.read()

  missing = []
  for rel_dir, metadata in ELECTRON_SPECIAL_CASES.items():
    if not _dir_has_files(os.path.join(scan_root, rel_dir)):
      continue
    name = metadata['Name']
    url = metadata['URL']
    title_marker = f'<span class="title">{html.escape(name)}</span>'
    url_marker = f'href="{html.escape(url)}"'
    if title_marker not in content or url_marker not in content:
      missing.append(f'{name} ({rel_dir})')

  if missing:
    try:
      os.remove(output_file)
    except OSError:
      pass
    sys.stderr.write(
      'ERROR: Missing Electron dependency license entries in '
      f'{output_file}: {", ".join(missing)}\n'
    )
    return 1
  return 0


def main():
  licenses.ADDITIONAL_PATHS = (
    tuple(licenses.ADDITIONAL_PATHS) + ELECTRON_ADDITIONAL_PATHS
  )
  licenses.SPECIAL_CASES.update(ELECTRON_SPECIAL_CASES)
  licenses.PRUNE_PATHS.update(ELECTRON_PRUNE_PATHS)

  ret = licenses.main()
  if ret != 0:
    return ret

  scan_root, output_file = _parse_credits_args(sys.argv[1:])
  if output_file is not None:
    return _verify_electron_credits(scan_root, output_file)
  return 0


if __name__ == '__main__':
  sys.exit(main())
