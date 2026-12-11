// Copyright (c) 2014 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/ui/views/menu_delegate.h"

#include <memory>

#include "content/public/browser/browser_thread.h"
#include "shell/browser/ui/electron_menu_model.h"
#include "shell/browser/ui/views/menu_bar.h"
#include "shell/browser/ui/views/menu_model_adapter.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/views/controls/button/menu_button.h"
#include "ui/views/controls/menu/menu_item_view.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/widget/widget.h"

namespace electron {

MenuDelegate::MenuDelegate(MenuBar* menu_bar) : menu_bar_(menu_bar) {}

MenuDelegate::~MenuDelegate() = default;

void MenuDelegate::RunMenu(ElectronMenuModel* model,
                           views::Button* button,
                           ui::mojom::MenuSourceType source_type) {
  gfx::Point screen_loc;
  views::View::ConvertPointToScreen(button, &screen_loc);
  // Subtract 1 from the height to make the popup flush with the button border.
  gfx::Rect bounds(screen_loc.x(), screen_loc.y(), button->width(),
                   button->height() - 1);

  if (source_type == ui::mojom::MenuSourceType::kKeyboard) {
    hold_first_switch_ = true;
  }

  id_ = button->GetID();
  adapter_ = std::make_unique<MenuModelAdapter>(model);

  auto item = std::make_unique<views::MenuItemView>(this);
  static_cast<MenuModelAdapter*>(adapter_.get())->BuildMenu(item.get());

  menu_runner_ = std::make_unique<views::MenuRunner>(
      std::move(item),
      views::MenuRunner::CONTEXT_MENU | views::MenuRunner::HAS_MNEMONICS);
  menu_runner_->RunMenuAt(
      button->GetWidget()->GetTopLevelWidget(),
      static_cast<views::MenuButton*>(button)->button_controller(), bounds,
      views::MenuAnchorPosition::kTopRight, source_type);
}

void MenuDelegate::ExecuteCommand(int id) {
  observers_.Notify(&Observer::OnBeforeExecuteCommand);
  adapter_->ExecuteCommand(id);
}

void MenuDelegate::ExecuteCommand(int id, int mouse_event_flags) {
  // Restoring focus to the window would dismiss a menu that should stay open.
  if (id != command_keeping_menu_open_)
    observers_.Notify(&Observer::OnBeforeExecuteCommand);
  command_keeping_menu_open_ = -1;
  adapter_->ExecuteCommand(id, mouse_event_flags);
}

bool MenuDelegate::ShouldExecuteCommandWithoutClosingMenu(int id,
                                                          const ui::Event& e) {
  const bool keep_open =
      adapter_->ShouldExecuteCommandWithoutClosingMenu(id, e);
  command_keeping_menu_open_ = keep_open ? id : -1;
  return keep_open;
}

bool MenuDelegate::IsTriggerableEvent(views::MenuItemView* source,
                                      const ui::Event& e) {
  return adapter_->IsTriggerableEvent(source, e);
}

bool MenuDelegate::GetAccelerator(int id, ui::Accelerator* accelerator) const {
  return adapter_->GetAccelerator(id, accelerator);
}

std::u16string MenuDelegate::GetLabel(int id) const {
  return adapter_->GetLabel(id);
}

const gfx::FontList* MenuDelegate::GetLabelFontList(int id) const {
  return adapter_->GetLabelFontList(id);
}

std::optional<SkColor> MenuDelegate::GetLabelColor(int id) const {
  return adapter_->GetLabelColor(id);
}

bool MenuDelegate::IsCommandEnabled(int id) const {
  return adapter_->IsCommandEnabled(id);
}

bool MenuDelegate::IsCommandVisible(int id) const {
  return adapter_->IsCommandVisible(id);
}

bool MenuDelegate::IsItemChecked(int id) const {
  return adapter_->IsItemChecked(id);
}

void MenuDelegate::WillShowMenu(views::MenuItemView* menu) {
  adapter_->WillShowMenu(menu);
}

void MenuDelegate::WillHideMenu(views::MenuItemView* menu) {
  adapter_->WillHideMenu(menu);
}

void MenuDelegate::OnMenuClosed(views::MenuItemView* menu) {
  observers_.Notify(&Observer::OnMenuClosed);

  // Only switch to new menu when current menu is closed.
  if (button_to_open_)
    button_to_open_->Activate(nullptr);
  delete this;
}

views::MenuItemView* MenuDelegate::GetSiblingMenu(
    views::MenuItemView* menu,
    const gfx::Point& screen_point,
    views::MenuAnchorPosition* anchor,
    bool* has_mnemonics,
    views::MenuButton**) {
  if (hold_first_switch_) {
    hold_first_switch_ = false;
    return nullptr;
  }

  // TODO(zcbenz): We should follow Chromium's logics on implementing the
  // sibling menu switches, this code is almost a hack.
  views::MenuButton* button;
  ElectronMenuModel* model;
  if (menu_bar_->GetMenuButtonFromScreenPoint(screen_point, &model, &button) &&
      button->GetID() != id_) {
    bool switch_in_progress = !!button_to_open_;
    // Always update target to open.
    button_to_open_ = button;
    // Switching menu asynchronously to avoid crash.
    if (!switch_in_progress) {
      content::GetUIThreadTaskRunner({})->PostTask(
          FROM_HERE, base::BindOnce(&MenuDelegate::CancelSelf,
                                    weak_factory_.GetWeakPtr()));
    }
  }

  return nullptr;
}

void MenuDelegate::CancelSelf() {
  if (menu_runner_)
    menu_runner_->Cancel();
}

}  // namespace electron
