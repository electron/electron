#!/usr/bin/env python3
"""Generates the GRIT resource_ids file for Electron's .grd files.

Electron's resources are repacked into the same .pak files as Chromium's, so
their IDs must not overlap. This runs GRIT's own resource ID assigner over
Chromium's //tools/gritsettings/resource_ids.spec, the same way
//tools/gritsettings:default_resource_ids does, then places Electron's .grd
files directly above the highest ID that Chromium reserves. The build fails if
Electron's IDs no longer fit in the 16-bit .pak resource ID space.
"""

import argparse
import os
import sys

SRC_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
sys.path.insert(0, os.path.join(SRC_DIR, 'tools', 'grit'))

# pylint: disable=wrong-import-position
from grit.tool.update_resource_ids import assigner, common, parser, reader

# .pak files store resource IDs as uint16.
MAX_RESOURCE_ID = 0xFFFF
# Matches the start ID alignment used by GRIT's assigner.
START_ID_ALIGN = 10


def read_spec(spec_path, seen_files):
  with open(spec_path, encoding='utf-8') as f:
    data = f.read()
  root_obj = parser.ResourceIdParser(data, parser.Tokenize(data)).Parse()
  items = common.BuildItemList(root_obj)
  src_dir = os.path.normpath(
      os.path.join(os.path.dirname(spec_path), root_obj['SRCDIR'].val))
  usages = reader.GenerateResourceUsages(items, spec_path, src_dir, False,
                                         seen_files)
  for item, tag_name_to_usage in usages:
    item.SetUsages(tag_name_to_usage)
  return data, root_obj, src_dir, items


def assign_ids(items):
  """Returns GRIT's (tag, start ID) assignments and the first unused ID."""
  ids = list(assigner.GenerateNewIds(items, False))
  return ids, max(start + tag.usage for tag, start in ids)


def write_if_changed(path, data):
  if os.path.exists(path):
    with open(path, encoding='utf-8') as f:
      if f.read() == data:
        return
  with open(path, 'w', encoding='utf-8') as f:
    f.write(data)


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
  _, _, _, chromium_items = read_spec(args.chromium_spec, seen_files)
  # Use the highest end ID across all of Chromium's (possibly mutually
  # exclusive) .grd branches, so Electron is above every one of them.
  _, chromium_end = assign_ids(chromium_items)

  data, root_obj, src_dir, electron_items = read_spec(args.electron_spec,
                                                      seen_files)
  electron_ids, electron_end = assign_ids(electron_items)
  electron_start = min(start for _, start in electron_ids)
  offset = common.AlignUp(chromium_end, START_ID_ALIGN) - electron_start

  last_id = electron_end + offset - 1
  if last_id > MAX_RESOURCE_ID:
    sys.exit(f'{args.electron_spec}: Electron resource IDs would end at '
             f'{last_id}, past the .pak limit of {MAX_RESOURCE_ID}, because '
             f"Chromium's resource IDs end at {chromium_end - 1}.")

  srcdir = os.path.relpath(src_dir, os.path.dirname(args.output))
  replacements = [(tag.lo, tag.hi, str(start + offset))
                  for tag, start in electron_ids]
  replacements.append((root_obj['SRCDIR'].lo, root_obj['SRCDIR'].hi,
                       repr(srcdir.replace('\\', '/'))))
  for lo, hi, text in sorted(replacements, reverse=True):
    data = data[:lo] + text + data[hi:]
  header = (f'# GENERATED FILE by {os.path.basename(__file__)}.\n'
            f'# Edit {os.path.relpath(args.electron_spec, src_dir)} instead.\n')
  write_if_changed(args.output, header + data)

  write_if_changed(args.depfile,
                   f'{args.output}: {" ".join(sorted(seen_files))}\n')


if __name__ == '__main__':
  main()
