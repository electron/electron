#!/usr/bin/env python3
"""Generate LICENSES.chromium.html with Electron's third-party dependencies.

Wraps Chromium's //tools/licenses/licenses.py so Electron's dependencies can be
registered without patching tools/licenses/licenses.py.
"""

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

_generate_credits = licenses.GenerateCredits


def _generate_checked_credits(args, metadatas):
  """licenses.GenerateCredits, but first fail if a checked-out Electron
  dependency has no entry; licenses.py drops metadata errors silently."""
  found = {m['dir'] for m in metadatas}
  missing = [
    f"{metadata['Name']} ({rel_dir})"
    for rel_dir, metadata in ELECTRON_SPECIAL_CASES.items()
    if rel_dir not in found
    and licenses._ContainsFiles(os.path.join(args.scan_root, rel_dir))
  ]
  if missing:
    sys.exit(
      'ERROR: Missing Electron dependency license entries: '
      + ', '.join(missing)
    )
  _generate_credits(args, metadatas)


def main():
  licenses.ADDITIONAL_PATHS += ELECTRON_ADDITIONAL_PATHS
  licenses.SPECIAL_CASES.update(ELECTRON_SPECIAL_CASES)
  licenses.GenerateCredits = _generate_checked_credits
  return licenses.main()


if __name__ == '__main__':
  sys.exit(main())
