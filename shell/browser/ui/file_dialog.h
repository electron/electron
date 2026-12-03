// Copyright (c) 2013 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_UI_FILE_DIALOG_H_
#define ELECTRON_SHELL_BROWSER_UI_FILE_DIALOG_H_

#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback_forward.h"
#include "base/memory/raw_ptr_exclusion.h"
#include "build/build_config.h"
#include "ui/gfx/native_ui_types.h"

#if BUILDFLAG(IS_LINUX)
#include <bits/stdint-uintn.h>
#endif

namespace electron {
class NativeWindow;
}

namespace gin_helper {
class Dictionary;
template <typename T>
class Promise;
}  // namespace gin_helper

namespace file_dialog {

// <description, extensions>
typedef std::pair<std::string, std::vector<std::string>> Filter;
typedef std::vector<Filter> Filters;

enum OpenFileDialogProperty {
  OPEN_DIALOG_OPEN_FILE = 1 << 0,
  OPEN_DIALOG_OPEN_DIRECTORY = 1 << 1,
  OPEN_DIALOG_MULTI_SELECTIONS = 1 << 2,
  OPEN_DIALOG_CREATE_DIRECTORY = 1 << 3,  // macOS
  OPEN_DIALOG_SHOW_HIDDEN_FILES = 1 << 4,
  OPEN_DIALOG_PROMPT_TO_CREATE = 1 << 5,                // Windows
  OPEN_DIALOG_NO_RESOLVE_ALIASES = 1 << 6,              // macOS
  OPEN_DIALOG_TREAT_PACKAGE_APP_AS_DIRECTORY = 1 << 7,  // macOS
  FILE_DIALOG_DONT_ADD_TO_RECENT = 1 << 8,              // Windows
};

enum SaveFileDialogProperty {
  SAVE_DIALOG_CREATE_DIRECTORY = 1 << 0,
  SAVE_DIALOG_SHOW_HIDDEN_FILES = 1 << 1,
  SAVE_DIALOG_TREAT_PACKAGE_APP_AS_DIRECTORY = 1 << 2,  // macOS
  SAVE_DIALOG_SHOW_OVERWRITE_CONFIRMATION = 1 << 3,     // Linux
  SAVE_DIALOG_DONT_ADD_TO_RECENT = 1 << 4,              // Windows
};

struct DialogSettings {
  RAW_PTR_EXCLUSION electron::NativeWindow* parent_window = nullptr;
  std::string title;
  std::string message;
  std::string button_label;
  std::string name_field_label;
  base::FilePath default_path;
  Filters filters;
  int properties = 0;
  bool shows_tag_field = true;
  bool force_detached = false;
  bool security_scoped_bookmarks = false;

  DialogSettings();
  DialogSettings(const DialogSettings&);
  ~DialogSettings();
};

bool ShowOpenDialogSync(const DialogSettings& settings,
                        std::vector<base::FilePath>* paths);

void ShowOpenDialog(const DialogSettings& settings,
                    gin_helper::Promise<gin_helper::Dictionary> promise);

std::optional<base::FilePath> ShowSaveDialogSync(
    const DialogSettings& settings);

void ShowSaveDialog(const DialogSettings& settings,
                    gin_helper::Promise<gin_helper::Dictionary> promise);

#if BUILDFLAG(IS_LINUX)
// --xdg-portal-required-version sets the minimum portal version for every file
// dialog of the process. Both functions return the effective minimum (never
// below Chromium's built-in minimum of 3).

// Applies the switch as it is now. Called at startup, for the dialogs that
// Chromium creates on its own (e.g. the File System Access pickers).
uint32_t ApplyRequiredPortalVersion();

// Applies the switch once more on its first call, as an app may have appended
// it since startup, and keeps that value from then on. The dialogs above call
// this; anything else here that creates a ui::SelectFileDialog has to call it
// first.
uint32_t GetRequiredPortalVersion();
#endif

#if BUILDFLAG(IS_MAC)
using OpenDialogCallback =
    base::OnceCallback<void(bool canceled,
                            const std::vector<base::FilePath>& paths)>;
using SaveDialogCallback =
    base::OnceCallback<void(bool canceled, const base::FilePath& path)>;

// The dialogs for a parent that is not a NativeWindow of this process: the
// panel is a sheet of `window`, which must not be null and which the
// settings' own parent is ignored for. An app shim's process shows the
// dialogs of its windows with these.
void ShowOpenDialogForNSWindow(const DialogSettings& settings,
                               gfx::NativeWindow window,
                               OpenDialogCallback callback);
void ShowSaveDialogForNSWindow(const DialogSettings& settings,
                               gfx::NativeWindow window,
                               SaveDialogCallback callback);
#endif

}  // namespace file_dialog

#endif  // ELECTRON_SHELL_BROWSER_UI_FILE_DIALOG_H_
