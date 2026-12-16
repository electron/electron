// Copyright (c) 2015 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_UI_WIN_ELECTRON_DESKTOP_WINDOW_TREE_HOST_WIN_H_
#define ELECTRON_SHELL_BROWSER_UI_WIN_ELECTRON_DESKTOP_WINDOW_TREE_HOST_WIN_H_

#include <windows.h>

#include <optional>

#include "ui/views/widget/desktop_aura/desktop_window_tree_host_win.h"

namespace electron {

class NativeWindowViews;

class ElectronDesktopWindowTreeHostWin : public views::DesktopWindowTreeHostWin,
                                         public ::ui::NativeThemeObserver {
 public:
  ElectronDesktopWindowTreeHostWin(
      NativeWindowViews* native_window_view,
      views::Widget* widget,
      views::DesktopNativeWidgetAura* desktop_native_widget_aura);
  ~ElectronDesktopWindowTreeHostWin() override;

  // disable copy
  ElectronDesktopWindowTreeHostWin(const ElectronDesktopWindowTreeHostWin&) =
      delete;
  ElectronDesktopWindowTreeHostWin& operator=(
      const ElectronDesktopWindowTreeHostWin&) = delete;

  // Dispatches a synthetic mouse message (WM_MOUSEMOVE / WM_MOUSELEAVE) into
  // the aura window tree; see NativeWindowViews::FlushForwardedMouseEvent()
  // for the caller.
  //
  // |client_point| is in physical pixels relative to the client area, like the
  // lParam of a real mouse message. For a WM_MOUSELEAVE, |ui::MouseEvent| takes
  // the position from the live cursor instead (ui::EventLocationFromMSG).
  //
  // The dispatch runs renderer and page code synchronously, so callers must not
  // touch the window after calling this.
  void DispatchSyntheticMouseMessage(UINT message,
                                     const gfx::Point& client_point);

 protected:
  // views::DesktopWindowTreeHostWin:
  void OnWidgetInitDone() override;
  bool ShouldUpdateWindowTransparency() const override;
  bool PreHandleMSG(UINT message,
                    WPARAM w_param,
                    LPARAM l_param,
                    LRESULT* result) override;
  void PostHandleMSG(UINT message, WPARAM w_param, LPARAM l_param) override;
  bool ShouldPaintAsActive() const override;
  bool GetDwmFrameInsetsInPixels(gfx::Insets* insets) const override;
  bool WidgetSizeIsClientSize() const override;
  bool GetClientAreaInsets(gfx::Insets* insets,
                           int frame_thickness) const override;
  bool HandleMouseEventForCaption(UINT message) const override;
  bool HandleMouseEvent(ui::MouseEvent* event) override;
  bool HandleIMEMessage(UINT message,
                        WPARAM w_param,
                        LPARAM l_param,
                        LRESULT* result) override;
  void Restore() override;

  // ui::NativeThemeObserver:
  void OnNativeThemeUpdated(ui::NativeTheme* observed_theme) override;
  bool ShouldWindowContentsBeTransparent() const override;

 private:
  raw_ptr<NativeWindowViews> native_window_view_;  // weak ref
  std::optional<bool> force_should_paint_as_active_;
  bool widget_init_done_ = false;
};

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_UI_WIN_ELECTRON_DESKTOP_WINDOW_TREE_HOST_WIN_H_
