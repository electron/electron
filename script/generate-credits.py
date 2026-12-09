#!/usr/bin/env python3
"""Generate LICENSES.chromium.html with Electron's third-party dependencies.

Runs Chromium's //tools/licenses/licenses.py with ELECTRON_METADATA_DIR added
via --extra-third-party-dirs. That directory's README.chromium describes the
shipped Electron DEPS checkouts that have no metadata file of their own.
"""

import os
import sys

SRC_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.insert(0, os.path.join(SRC_ROOT, 'tools', 'licenses'))

# pylint: disable=wrong-import-position,import-error
import licenses
# pylint: enable=wrong-import-position,import-error

# Relative to SRC_ROOT, as --extra-third-party-dirs requires.
ELECTRON_METADATA_DIR = os.path.join('electron', 'build', 'licenses')


def main():
  # licenses.py silently drops an entry that fails to parse or whose license
  # file is missing, so check Electron's entries first.
  _, errors = licenses.ParseDir(ELECTRON_METADATA_DIR, SRC_ROOT)
  if errors:
    sys.exit(
      f'ERROR: Invalid license metadata in {ELECTRON_METADATA_DIR}:\n'
      + '\n'.join(errors)
    )
  sys.argv.append(f'--extra-third-party-dirs={ELECTRON_METADATA_DIR}')
  return licenses.main()


if __name__ == '__main__':
  sys.exit(main())
