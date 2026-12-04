# Copyright (c) 2026 Electron contributors.
# Use of this source code is governed by the MIT license that can be
# found in the LICENSE file.
#
# Resource IDs for Electron's .grd files, in the same format as
# //tools/gritsettings/resource_ids.spec. build/generate_resource_ids.py
# reassigns them with GRIT's assigner, starting above the highest ID that
# Chromium reserves, so they cannot collide with Chromium's IDs during repack.
{
  "SRCDIR": "../..",

  "electron/build/electron_resources.grd": {
    "messages": [10],
    "includes": [20],
  },
}
