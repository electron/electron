// Copyright (c) 2016 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_UI_VIEWS_MENU_MODEL_ADAPTER_H_
#define ELECTRON_SHELL_BROWSER_UI_VIEWS_MENU_MODEL_ADAPTER_H_

#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "ui/views/controls/menu/menu_model_adapter.h"

namespace electron {

class ElectronMenuModel;

class MenuModelAdapter : public views::MenuModelAdapter {
 public:
  explicit MenuModelAdapter(
      ElectronMenuModel* menu_model,
      base::RepeatingClosure on_menu_closed_callback = base::NullCallback());
  ~MenuModelAdapter() override;

  // disable copy
  MenuModelAdapter(const MenuModelAdapter&) = delete;
  MenuModelAdapter& operator=(const MenuModelAdapter&) = delete;

  // views::MenuModelAdapter
  using views::MenuModelAdapter::ExecuteCommand;
  void ExecuteCommand(int id, int mouse_event_flags) override;
  bool ShouldExecuteCommandWithoutClosingMenu(int id,
                                              const ui::Event& e) override;

  // ui::MenuModelDelegate
  void OnMenuClearingDelegate() override;

 protected:
  // views::MenuModelAdapter
  bool GetAccelerator(int id, ui::Accelerator* accelerator) const override;

 private:
  // Null once detached from the model, which the adapter may then outlive.
  raw_ptr<ElectronMenuModel> menu_model_;
  // Set between ShouldExecuteCommandWithoutClosingMenu() answering true and
  // the ExecuteCommand() call MenuController makes right after it.
  int command_keeping_menu_open_ = -1;

  base::WeakPtrFactory<MenuModelAdapter> weak_factory_{this};
};

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_UI_VIEWS_MENU_MODEL_ADAPTER_H_
