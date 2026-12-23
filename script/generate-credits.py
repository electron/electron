#!/usr/bin/env python3
"""Generate LICENSES.chromium.html with Electron's third-party dependencies.

Runs Chromium's //tools/licenses/licenses.py with ELECTRON_METADATA_DIR added
via --extra-third-party-dirs. That directory's README.chromium describes the
shipped Electron DEPS checkouts that have no metadata file of their own.

`generate-credits.py check-metadata --depfile <depfile> <stamp>` only checks
that metadata, so builds that skip the slow credits file still catch errors
in it.
"""

import argparse
import os
import sys

SRC_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.insert(0, os.path.join(SRC_ROOT, 'build'))
sys.path.insert(0, os.path.join(SRC_ROOT, 'tools', 'licenses'))

# pylint: disable=wrong-import-position,import-error
import action_helpers
import licenses
# pylint: enable=wrong-import-position,import-error

# Relative to SRC_ROOT, as --extra-third-party-dirs requires.
ELECTRON_METADATA_DIR = os.path.join('electron', 'build', 'licenses')


def check_metadata():
  """Returns the license files of Electron's entries, relative to SRC_ROOT.

  Exits on any error in the metadata.
  """
  # licenses.py silently drops an entry that fails to parse or whose license
  # file is missing, so check Electron's entries first.
  metadata, errors = licenses.ParseDir(
    ELECTRON_METADATA_DIR, SRC_ROOT, optional_keys=licenses.OPTIONAL_FIELDS
  )
  if not metadata and not errors:
    errors = ['No metadata entries found']
  license_files = [
    path for entry in metadata for path in entry.get('License File', ())
  ]
  for path in license_files:
    if not os.path.isfile(os.path.join(SRC_ROOT, path)):
      errors.append(f'License file is not a regular file: {path}')
  if errors:
    sys.exit(
      f'ERROR: Invalid license metadata in {ELECTRON_METADATA_DIR}:\n'
      + '\n'.join(errors)
    )
  return license_files


def run_check_metadata(argv):
  parser = argparse.ArgumentParser(prog='generate-credits.py check-metadata')
  parser.add_argument('--depfile', required=True)
  parser.add_argument('stamp')
  args = parser.parse_args(argv)
  license_files = check_metadata()
  with action_helpers.atomic_output(args.stamp):
    pass
  # Rerun the check when any license file it found changes.
  action_helpers.write_depfile(
    args.depfile,
    os.path.relpath(args.stamp),
    [os.path.relpath(os.path.join(SRC_ROOT, path)) for path in license_files],
  )


def main():
  if sys.argv[1:2] == ['check-metadata']:
    run_check_metadata(sys.argv[2:])
    return 0
  check_metadata()
  sys.argv.append(f'--extra-third-party-dirs={ELECTRON_METADATA_DIR}')
  return licenses.main()


if __name__ == '__main__':
  sys.exit(main())
