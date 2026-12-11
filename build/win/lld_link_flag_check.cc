// Copyright (c) 2026 Microsoft Corporation.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

// Linked with linker flags that only release builds otherwise use, so that
// every build checks that the linker still accepts them. See
// :lld_link_flag_check in //electron/BUILD.gn.
int main() {
  return 0;
}
