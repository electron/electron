// Copyright (c) 2014 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_API_ELECTRON_API_MENU_VIEWS_H_
#define ELECTRON_SHELL_BROWSER_API_ELECTRON_API_MENU_VIEWS_H_

#include <memory>

#include "base/containers/flat_map.h"
#include "gin/weak_cell.h"
#include "shell/browser/api/electron_api_menu.h"
#include "shell/browser/ui/views/menu_model_adapter.h"
#include "ui/views/controls/menu/menu_runner.h"

namespace electron::api {

class MenuViews : public Menu {
 public:
  explicit MenuViews(gin::Arguments* args);
  ~MenuViews() override;

  void Trace(cppgc::Visitor*) const override;

 protected:
  // Menu
  void PopupAt(BaseWindow* window,
               std::optional<WebFrameMain*> frame,
               int x,
               int y,
               int positioning_item,
               ui::mojom::MenuSourceType source_type,
               base::OnceClosure callback) override;
  void ClosePopupAt(int32_t window_id) override;

 private:
  void OnClosed(int32_t window_id, base::OnceClosure callback);

  struct OpenPopup {
    OpenPopup();
    OpenPopup(OpenPopup&&);
    OpenPopup& operator=(OpenPopup&&);
    ~OpenPopup();

    // Declared first so it outlives |runner|, whose items use it as delegate.
    std::unique_ptr<electron::MenuModelAdapter> adapter;
    std::unique_ptr<views::MenuRunner> runner;
  };

  static void ReleasePopup(OpenPopup popup);

  // window ID -> open context menu
  base::flat_map<int32_t, OpenPopup> open_popups_;

  gin::WeakCellFactory<MenuViews> weak_cell_factory_{this};
};

}  // namespace electron::api

#endif  // ELECTRON_SHELL_BROWSER_API_ELECTRON_API_MENU_VIEWS_H_
