// Copyright (c) 2026 Microsoft, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/api/electron_api_browser_window.h"

#import <Cocoa/Cocoa.h>

#include "content/public/browser/web_contents.h"
#include "shell/browser/api/electron_api_web_contents.h"
#include "shell/browser/native_window.h"
#include "ui/gfx/native_ui_types.h"

namespace electron::api {

bool BrowserWindow::FocusIsInAnotherView() {
  // The views focus manager doesn't track focus between web contents on macOS:
  // AppKit keeps the key window's first responder across deactivation, so it
  // still names the child WebContentsView the user focused when the window
  // becomes key again.
  // The real NSWindow and first responder are in the shim; keep old behavior.
  if (window()->IsInAppShim())
    return false;
  WebContents* api_web_contents = GetLiveWebContents();
  if (!api_web_contents)
    return false;
  NSWindow* nswindow = window()->GetNativeWindow().GetNativeNSWindow();
  NSView* content_view = [nswindow contentView];
  NSView* primary =
      api_web_contents->web_contents()->GetNativeView().GetNativeNSView();
  NSResponder* responder = [nswindow firstResponder];
  if (!content_view || !primary || ![responder isKindOfClass:[NSView class]])
    return false;
  NSView* focused = static_cast<NSView*>(responder);
  return focused != content_view && [focused isDescendantOf:content_view] &&
         ![focused isDescendantOf:primary];
}

}  // namespace electron::api
