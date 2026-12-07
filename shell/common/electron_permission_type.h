// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_COMMON_ELECTRON_PERMISSION_TYPE_H_
#define ELECTRON_SHELL_COMMON_ELECTRON_PERMISSION_TYPE_H_

#include <variant>

#include "third_party/blink/public/common/permissions/permission_utils.h"

namespace electron {

enum class ElectronPermissionType {
  kDeprecatedSyncClipboardRead,
  kFileSystem,
  kFullscreen,
  kHid,
  kOpenExternal,
  kSerial,
  kUsb,
};

using PermissionType =
    std::variant<blink::PermissionType, ElectronPermissionType>;

}  // namespace electron

#endif  // ELECTRON_SHELL_COMMON_ELECTRON_PERMISSION_TYPE_H_
