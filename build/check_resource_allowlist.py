#!/usr/bin/env python3
"""Verifies that every grit resource referenced by the electron binary is
present in at least one of the .pak files we ship.

The resource allowlist is the set of resource IDs referenced by the binary
(see //electron:electron_resource_allowlist). Any allowlisted ID
that no shipped .pak provides means native code can ask ResourceBundle for a
resource that does not exist at runtime -- typically because a .grd was added
or moved upstream and electron_paks.gni was not updated. That normally ships
as a silently empty string; this check turns it into a build failure instead.
"""

import argparse
import fnmatch
import glob
import os
import re
import sys

SRC_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.append(os.path.join(SRC_DIR, 'build'))

# pylint: disable=wrong-import-position
import action_helpers

_DEFINE_RE = re.compile(r'#define (\S+) \(::ui::AllowlistedResource<(\d+)>')


def has_exact_case(base_dir, parts):
  """Returns True if base_dir/parts is a file with exact on-disk casing."""
  if not parts:
    return False
  cur = base_dir
  for part in parts:
    try:
      entries = os.listdir(cur)
    except OSError:
      return False
    if part not in entries:
      return False
    cur = os.path.join(cur, part)
  return os.path.isfile(cur)


def parse_header(header_path):
  """Yields (resource_id, name) pairs from a grit-generated header."""
  try:
    with open(header_path, encoding='utf-8', errors='ignore') as f:
      text = f.read()
  except OSError:
    return []
  return [(int(m.group(2)), m.group(1)) for m in _DEFINE_RE.finditer(text)]


def load_id_names(gen_dir):
  """Maps resource id -> (name, rel, header_path) from grit headers."""
  names = {}
  pattern = os.path.join(glob.escape(gen_dir), '**', 'grit', '*.h')
  for header in sorted(glob.glob(pattern, recursive=True)):
    entries = parse_header(header)
    if not entries:
      continue
    rel = os.path.relpath(header, gen_dir).replace(os.sep, '/')
    for resource_id, name in entries:
      names.setdefault(resource_id, (name, rel, header))
  return names


def main():
  parser = argparse.ArgumentParser(description=__doc__)
  parser.add_argument('--allowlist', required=True,
                      help='Path to the generated resource allowlist')
  parser.add_argument('--pak', action='append', default=[],
                      help='A shipped .pak file (repeatable)')
  parser.add_argument('--gen-dir', required=True,
                      help='Root gen dir, used to map ids back to names')
  parser.add_argument('--grit-dir', required=True,
                      help='Path to //tools/grit for the data_pack module')
  parser.add_argument('--suppressions',
                      help='Optional file of resource names/ids to ignore')
  parser.add_argument('--stamp', required=True, help='Stamp file to touch')
  action_helpers.add_depfile_arg(parser)
  args = parser.parse_args()

  sys.path.insert(0, args.grit_dir)
  from grit.format import data_pack

  with open(args.allowlist, encoding='utf-8') as f:
    allowlisted = {int(line) for line in f.read().split()}

  shipped = set()
  for pak in args.pak:
    shipped.update(data_pack.ReadDataPack(pak).resources.keys())

  suppressed_name_globs = []
  suppressed_headers = set()
  suppressed_ids = set()
  if args.suppressions:
    with open(args.suppressions, encoding='utf-8') as f:
      for line in f:
        line = line.split('#', 1)[0].strip()
        if not line:
          continue
        if line.isdigit():
          suppressed_ids.add(int(line))
        elif line.startswith('header:'):
          suppressed_headers.add(
              line[len('header:'):].strip().replace('\\', '/').lstrip('/'))
        else:
          suppressed_name_globs.append(line)

  depfile_inputs = set()
  missing = allowlisted - shipped - suppressed_ids

  # Resolve explicit header: suppressions directly before scanning gen/ so
  # passing builds avoid walking tens of thousands of generated files.
  if missing and suppressed_headers:
    for rel in sorted(suppressed_headers):
      parts = rel.split('/')
      if not has_exact_case(args.gen_dir, parts):
        continue
      header_path = os.path.join(args.gen_dir, *parts)
      header_ids = {
          resource_id for resource_id, _ in parse_header(header_path)
      }
      matched = missing & header_ids
      if matched:
        depfile_inputs.add(header_path)
        missing -= matched

  if missing:
    names = load_id_names(args.gen_dir)

    if suppressed_name_globs:
      remaining = set()
      for m in missing:
        name, _, header_path = names.get(m, ('', '', ''))
        if any(
            fnmatch.fnmatchcase(name, pattern)
            for pattern in suppressed_name_globs):
          if header_path:
            depfile_inputs.add(header_path)
        else:
          remaining.add(m)
      missing = remaining

  if missing:
    print('error: %d resource(s) are referenced by the electron binary but '
          'are not present in any shipped .pak file.' % len(missing),
          file=sys.stderr)
    print('Add the .grd that provides them to build/electron_paks.gni, or, if '
          'the referencing code is genuinely unreachable in Electron, add the '
          'resource name to the suppressions file.\n', file=sys.stderr)
    for resource_id in sorted(missing):
      name, header, _ = names.get(resource_id, ('<unknown>', '<unknown header>', ''))
      print('  %s (id %d) from %s' % (name, resource_id, header),
            file=sys.stderr)
    return 1

  if args.depfile:
    action_helpers.write_depfile(args.depfile, args.stamp, depfile_inputs)
  # Always update the stamp mtime so Ninja restat=1 still propagates .pak
  # rebuilds through this target into electron_dist_zip.
  with open(args.stamp, 'w', encoding='utf-8'):
    pass
  return 0


if __name__ == '__main__':
  sys.exit(main())
