#!/usr/bin/env python3
"""Generates the GRIT resource_ids file for Electron's .grd files.

Electron's resources are repacked into the same .pak files as Chromium's, so
their IDs must not overlap. This runs GRIT's own resource ID assigner over
Chromium's //tools/gritsettings/resource_ids.spec, the same way
//tools/gritsettings:default_resource_ids does, then places Electron's .grd
files above the highest ID that Chromium reserves. The build fails if
Electron's IDs no longer fit in the 16-bit .pak resource ID space.
"""

import argparse
import os
import sys

SRC_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.insert(0, os.path.join(SRC_DIR, 'tools', 'grit'))
sys.path.append(os.path.join(SRC_DIR, 'build'))

# pylint: disable=wrong-import-position
import action_helpers
from grit.tool.update_resource_ids import assigner, common, parser, reader

# .pak files store resource IDs as uint16.
MAX_RESOURCE_ID = 0xFFFF
# Matches the start ID alignment used by GRIT's assigner.
START_ID_ALIGN = 10


def assign_ids(spec_path, seen_files):
  """Runs GRIT's resource ID assigner over the spec at |spec_path|.

  Adds the .grd and .grdp files it reads to |seen_files|. Returns the spec's
  text, its parsed root object, its source root, and GRIT's (tag, start ID)
  pairs.
  """
  with open(spec_path, encoding='utf-8') as f:
    data = f.read()
  root_obj = parser.ResourceIdParser(data, parser.Tokenize(data)).Parse()
  items = common.BuildItemList(root_obj)
  src_dir = os.path.normpath(
      os.path.join(os.path.dirname(spec_path), root_obj['SRCDIR'].val))
  for item, tag_name_to_usage in reader.GenerateResourceUsages(
      items, spec_path, src_dir, False, seen_files):
    item.SetUsages(tag_name_to_usage)
  return data, root_obj, src_dir, list(assigner.GenerateNewIds(items, False))


def end_id(ids):
  """Returns the first ID after all of the (tag, start ID) pairs in |ids|."""
  return max(start + tag.usage for tag, start in ids)


def main():
  arg_parser = argparse.ArgumentParser(description=__doc__)
  arg_parser.add_argument('--chromium-spec', required=True,
                          help="Path to Chromium's resource_ids.spec")
  arg_parser.add_argument('--electron-spec', required=True,
                          help="Path to Electron's resource_ids.spec")
  arg_parser.add_argument('--output', required=True,
                          help='Path of the resource_ids file to write')
  arg_parser.add_argument('--depfile', required=True,
                          help='Path of the depfile to write')
  args = arg_parser.parse_args()

  seen_files = set()
  # Use the highest end ID across all of Chromium's (possibly mutually
  # exclusive) .grd branches, so Electron is above every one of them.
  *_, chromium_ids = assign_ids(args.chromium_spec, seen_files)
  chromium_end = end_id(chromium_ids)

  data, root_obj, src_dir, electron_ids = assign_ids(args.electron_spec,
                                                     seen_files)
  offset = (common.AlignUp(chromium_end, START_ID_ALIGN) -
            min(start for _, start in electron_ids))

  last_id = end_id(electron_ids) + offset - 1
  if last_id > MAX_RESOURCE_ID:
    sys.exit(f'{args.electron_spec}: Electron resource IDs would end at '
             f'{last_id}, past the .pak limit of {MAX_RESOURCE_ID}, because '
             f"Chromium's resource IDs end at {chromium_end - 1}.")

  new_srcdir = os.path.relpath(src_dir, os.path.dirname(args.output))
  replacements = [(tag.lo, tag.hi, str(start + offset))
                  for tag, start in electron_ids]
  replacements.append((root_obj['SRCDIR'].lo, root_obj['SRCDIR'].hi,
                       repr(new_srcdir.replace('\\', '/'))))
  for lo, hi, text in sorted(replacements, reverse=True):
    data = data[:lo] + text + data[hi:]
  header = (f'# GENERATED FILE by {os.path.basename(__file__)}.\n'
            f'# Edit {os.path.relpath(args.electron_spec, src_dir)} instead.\n')
  with action_helpers.atomic_output(args.output, mode='w',
                                    encoding='utf-8') as f:
    f.write(header + data)

  action_helpers.write_depfile(args.depfile, args.output, seen_files)


if __name__ == '__main__':
  main()
