// Copyright (c) 2014 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/api/electron_api_menu_views.h"

#include <memory>
#include <utility>

#include "content/public/browser/browser_task_traits.h"
#include "content/public/browser/browser_thread.h"
#include "gin/persistent.h"
#include "shell/browser/api/electron_api_base_window.h"
#include "shell/browser/api/electron_api_web_frame_main.h"
#include "shell/browser/native_window_views.h"
#include "shell/common/callback_util.h"
#include "ui/display/screen.h"
#include "ui/views/controls/menu/menu_item_view.h"
#include "v8/include/cppgc/allocation.h"
#include "v8/include/v8-cppgc.h"

using views::MenuRunner;

namespace electron::api {

MenuViews::MenuViews(gin::Arguments* args) : Menu(args) {}

MenuViews::~MenuViews() = default;

void MenuViews::Trace(cppgc::Visitor* visitor) const {
  Menu::Trace(visitor);
  visitor->Trace(weak_cell_factory_);
}

void MenuViews::PopupAt(BaseWindow* window,
                        std::optional<WebFrameMain*> frame,
                        int x,
                        int y,
                        int positioning_item,
                        ui::mojom::MenuSourceType source_type,
                        base::OnceClosure callback) {
  const NativeWindow* native_window = window->window();
  if (!native_window)
    return;

  // (-1, -1) means showing on mouse location.
  gfx::Point location;
  if (x == -1 || y == -1) {
    location = display::Screen::Get()->GetCursorScreenPoint();
  } else {
    gfx::Point origin = native_window->GetContentBounds().origin();
    location = gfx::Point(origin.x() + x, origin.y() + y);
  }

  int flags = MenuRunner::CONTEXT_MENU | MenuRunner::HAS_MNEMONICS;

  // Make sure the Menu object would not be garbage-collected until the callback
  // has run.
  base::OnceClosure callback_with_ref = BindSelfToClosure(std::move(callback));

  // Show the menu.
  //
  // Note that while views::MenuRunner accepts RepeatingCallback as close
  // callback, it is fine passing OnceCallback to it because we reset the
  // menu runner immediately when the menu is closed.
  int32_t window_id = window->weak_map_id();
  v8::Isolate* isolate = v8::Isolate::GetCurrent();
  auto close_callback = electron::AdaptCallbackForRepeating(
      base::BindOnce(&MenuViews::OnClosed,
                     gin::WrapPersistent(weak_cell_factory_.GetWeakCell(
                         isolate->GetCppHeap()->GetAllocationHandle())),
                     window_id, std::move(callback_with_ref)));
  // Build the menu through Electron's adapter rather than handing the model to
  // MenuRunner, so per-item options such as `closeMenuOnClick` reach Views.
  OpenPopup popup;
  popup.adapter =
      std::make_unique<electron::MenuModelAdapter>(model(), close_callback);
  popup.runner =
      std::make_unique<MenuRunner>(popup.adapter->CreateMenu(), flags);
  auto* const runner_ptr = popup.runner.get();
  open_popups_[window_id] = std::move(popup);
  runner_ptr->RunMenuAt(native_window->widget(), nullptr,
                        gfx::Rect{location, gfx::Size{}},
                        views::MenuAnchorPosition::kTopLeft, source_type);

  // MenuRunner silently no-ops if another menu is active and never runs the
  // close callback; treat that as an immediate close so nothing leaks.
  if (auto iter = open_popups_.find(window_id);
      iter != open_popups_.end() && iter->second.runner.get() == runner_ptr &&
      !runner_ptr->IsRunning()) {
    close_callback.Run();
  }
}

void MenuViews::ClosePopupAt(int32_t window_id) {
  if (auto iter = open_popups_.find(window_id); iter != open_popups_.end()) {
    // Close the runner for the window.
    iter->second.runner->Cancel();
    return;
  }

  if (window_id == -1) {
    // When -1 is passed in, close all opened runners.
    // Note: `Cancel()` invalidaes iters, so move() to a temp before looping
    auto tmp = std::move(open_popups_);
    for (auto& [id, popup] : tmp) {
      popup.runner->Cancel();
      ReleasePopup(std::move(popup));
    }
  }
}

void MenuViews::OnClosed(int32_t window_id, base::OnceClosure callback) {
  if (auto iter = open_popups_.find(window_id); iter != open_popups_.end()) {
    OpenPopup popup = std::move(iter->second);
    open_popups_.erase(iter);
    ReleasePopup(std::move(popup));
  }
  std::move(callback).Run();
}

// static
void MenuViews::ReleasePopup(OpenPopup popup) {
  popup.runner.reset();
  // Called from the adapter's own OnMenuClosed(), and the menu may defer its
  // teardown until the MenuController's stack unwinds, so free the adapter
  // later (as views::internal::MenuRunnerImplAdapter does).
  if (!popup.adapter)
    return;
  popup.adapter->DetachFromMenuModel();
  content::GetUIThreadTaskRunner({})->DeleteSoon(FROM_HERE,
                                                 std::move(popup.adapter));
}

MenuViews::OpenPopup::OpenPopup() = default;
MenuViews::OpenPopup::OpenPopup(OpenPopup&&) = default;
MenuViews::OpenPopup& MenuViews::OpenPopup::operator=(OpenPopup&&) = default;
MenuViews::OpenPopup::~OpenPopup() = default;

// static
Menu* Menu::Create(v8::Isolate* isolate, gin::Arguments* args) {
  Menu* menu = cppgc::MakeGarbageCollected<MenuViews>(
      isolate->GetCppHeap()->GetAllocationHandle(), args);
  return menu;
}

}  // namespace electron::api
