# Copyright (c) 2026 Electron contributors.
# Use of this source code is governed by the MIT license that can be
# found in the LICENSE file.
#
# Resource ID layout for Electron's .grd files, in the same format as
# //tools/gritsettings/resource_ids.spec. The numbers are fake start IDs that
# only determine ordering. build/generate_resource_ids.py turns this into the
# real resource_ids file, placing Electron's IDs directly above the highest ID
# that Chromium reserves so they cannot collide during repack.
{
  "SRCDIR": "../..",

  "electron/build/electron_resources.grd": {
    "messages": [10],
    "includes": [20],
  },
}
