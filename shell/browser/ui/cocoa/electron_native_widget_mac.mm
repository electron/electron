// Copyright (c) 2018 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/ui/cocoa/electron_native_widget_mac.h"

#include <string>

#include "shell/browser/ui/cocoa/electron_ns_panel.h"
#include "shell/browser/ui/cocoa/electron_ns_window.h"
#include "ui/views/cocoa/native_widget_mac_ns_window_host.h"

namespace electron {

ElectronNativeWidgetMac::ElectronNativeWidgetMac(
    NativeWindowMac* shell,
    const std::string& window_type,
    NSUInteger style_mask,
    views::internal::NativeWidgetDelegate* delegate)
    : views::NativeWidgetMac(delegate),
      shell_(shell),
      window_type_(window_type),
      style_mask_(style_mask) {}

ElectronNativeWidgetMac::~ElectronNativeWidgetMac() = default;

void ElectronNativeWidgetMac::CreateInProcessNSWindow(
    const remote_cocoa::mojom::CreateWindowParams* params) {
  NativeWidgetMacNSWindow* window = nil;
  if (window_type_ == "panel") {
    window = [[ElectronNSPanel alloc] initWithShell:shell_
                                          styleMask:style_mask_];
  } else {
    window = [[ElectronNSWindow alloc] initWithShell:shell_
                                           styleMask:style_mask_];
  }
  GetNSWindowHost()->CreateInProcessNSWindowBridge(window);
}

}  // namespace electron
