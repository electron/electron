// Copyright (c) 2016 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/ui/views/menu_model_adapter.h"

#include <utility>

#include "shell/browser/ui/electron_menu_model.h"
#include "ui/views/controls/menu/menu_controller.h"
#include "ui/views/controls/menu/menu_item_view.h"
#include "ui/views/controls/menu/submenu_view.h"

namespace electron {

MenuModelAdapter::MenuModelAdapter(
    ElectronMenuModel* menu_model,
    base::RepeatingClosure on_menu_closed_callback)
    : views::MenuModelAdapter(menu_model, std::move(on_menu_closed_callback)),
      menu_model_(menu_model) {}

MenuModelAdapter::~MenuModelAdapter() = default;

bool MenuModelAdapter::GetAccelerator(int id,
                                      ui::Accelerator* accelerator) const {
  ui::MenuModel* model = menu_model_;
  size_t index = 0;
  if (model &&
      ui::MenuModel::GetModelAndIndexForCommandId(id, &model, &index)) {
    return static_cast<ElectronMenuModel*>(model)->GetAcceleratorAtWithParams(
        index, true, accelerator);
  }
  return false;
}

void MenuModelAdapter::OnMenuClearingDelegate() {
  views::MenuModelAdapter::OnMenuClearingDelegate();
  menu_model_ = nullptr;
}

bool MenuModelAdapter::ShouldExecuteCommandWithoutClosingMenu(
    int id,
    const ui::Event& e) {
  ui::MenuModel* model = menu_model_;
  size_t index = 0;
  const bool keep_open =
      model &&
      ui::MenuModel::GetModelAndIndexForCommandId(id, &model, &index) &&
      !static_cast<ElectronMenuModel*>(model)->ShouldCloseMenuOnClickAt(index);
  command_keeping_menu_open_ = keep_open ? id : -1;
  return keep_open;
}

void MenuModelAdapter::ExecuteCommand(int id, int mouse_event_flags) {
  const bool menu_stays_open = id == command_keeping_menu_open_;
  command_keeping_menu_open_ = -1;
  // The app's click handler may close or rebuild the menu, destroying |this|.
  auto weak_this = weak_factory_.GetWeakPtr();
  views::MenuModelAdapter::ExecuteCommand(id, mouse_event_flags);
  if (!weak_this || !menu_stays_open)
    return;

  // The open menu caches each item's check state, so repaint the clicked
  // item's siblings: a radio click unchecks the rest of its group.
  views::MenuController* controller =
      views::MenuController::GetActiveInstance();
  if (!controller)
    return;
  views::MenuItemView* item = controller->GetSelectedMenuItem();
  views::MenuItemView* parent = item ? item->GetParentMenuItem() : nullptr;
  if (!parent || !parent->HasSubmenu())
    return;
  for (views::MenuItemView* sibling : parent->GetSubmenu()->GetMenuItems())
    sibling->RefreshCheckmarkState();
}

}  // namespace electron
