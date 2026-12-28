// Copyright (c) 2026 Electron contributors.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/api/electron_api_web_contents.h"
#include "shell/browser/api/electron_api_web_contents_view.h"
#include "shell/browser/api/electron_api_web_contents_view_host.h"

#import <Cocoa/Cocoa.h>
#include <objc/runtime.h>

#include "base/check.h"

namespace {

// Key for the associated object that marks a view as ignoring mouse events.
char kIgnoreMouseEventsKey;

NSView* IgnoringHitTest(id self_view, SEL _cmd, NSPoint point);

bool IsIgnoringMouseEvents(NSView* view) {
  return [objc_getAssociatedObject(view, &kIgnoreMouseEventsKey) boolValue];
}

// Returns the -hitTest: implementation below our override. Skipping our IMP
// also avoids recursing into KVO subclasses that inherit it.
IMP OriginalHitTest(Class cls) {
  SEL hit_test = @selector(hitTest:);
  for (Class superclass = class_getSuperclass(cls); superclass;
       superclass = class_getSuperclass(superclass)) {
    IMP implementation = class_getMethodImplementation(superclass, hit_test);
    if (implementation != reinterpret_cast<IMP>(IgnoringHitTest))
      return implementation;
  }
  return nullptr;
}

// -hitTest: override installed on classes of views that ignore mouse events.
// Returning nil is AppKit's "this point isn't mine" signal, so the superview
// keeps walking its other subviews, like aura's EventTargetingPolicy::kNone.
NSView* IgnoringHitTest(id self_view, SEL _cmd, NSPoint point) {
  if (IsIgnoringMouseEvents(self_view))
    return nil;

  IMP original = OriginalHitTest(object_getClass(self_view));
  if (!original)
    return nil;
  using HitTestImpl = NSView* (*)(id, SEL, NSPoint);
  return reinterpret_cast<HitTestImpl>(original)(self_view, _cmd, point);
}

// Installs the -hitTest: override on |view|'s class once, leaving the
// implementation inherited by other views and the object's class untouched.
void InstallIgnoringHitTest(NSView* view) {
  Class cls = object_getClass(view);
  if (class_getMethodImplementation(cls, @selector(hitTest:)) ==
      reinterpret_cast<IMP>(IgnoringHitTest)) {
    return;  // Already installed, here or on a subclass.
  }

  Method inherited = class_getInstanceMethod(cls, @selector(hitTest:));
  if (!inherited)
    return;
  // Fails only if the class implements -hitTest: itself; fail loudly rather
  // than silently not ignoring if a Chromium class starts overriding it.
  const BOOL added = class_addMethod(cls, @selector(hitTest:),
                                     reinterpret_cast<IMP>(IgnoringHitTest),
                                     method_getTypeEncoding(inherited));
  CHECK(added) << "class already implements -hitTest: " << class_getName(cls);
}

void SetViewHitTestable(NSView* view, bool hit_testable) {
  if (hit_testable) {
    // The override stays on the class; hit testing behaves normally again.
    objc_setAssociatedObject(view, &kIgnoreMouseEventsKey, nil,
                             OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    return;
  }

  InstallIgnoringHitTest(view);
  objc_setAssociatedObject(view, &kIgnoreMouseEventsKey, @YES,
                           OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

}  // namespace

namespace electron::api {

void WebContentsViewHost::ApplyIgnoreMouseEvents(bool ignore) {
  // Another WebContentsView may have adopted the webContents, so only the
  // owner applies the setting.
  if (!GetOwnedInspectableView())
    return;
  if (!api_web_contents_ || !api_web_contents_->web_contents())
    return;

  NSView* content_view =
      api_web_contents_->web_contents()->GetNativeView().GetNativeNSView();
  if (!content_view)
    return;

  SetViewHitTestable(content_view, !ignore);
}

}  // namespace electron::api
