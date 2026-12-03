// Copyright (c) 2019 Slack Technologies, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/api/electron_api_native_theme.h"

#include <string>

#include "base/no_destructor.h"
#include "content/public/browser/browser_thread.h"
#include "gin/persistent.h"
#include "shell/browser/javascript_environment.h"
#include "shell/common/gin_converters/std_converter.h"
#include "shell/common/gin_helper/dictionary.h"
#include "shell/common/gin_helper/object_template_builder.h"
#include "shell/common/gin_helper/wrappable_pointer_tags.h"
#include "shell/common/node_includes.h"
#include "ui/native_theme/native_theme.h"
#include "v8/include/cppgc/allocation.h"
#include "v8/include/cppgc/persistent.h"
#include "v8/include/v8-cppgc.h"

#if BUILDFLAG(IS_LINUX)
#include "ui/color/system_theme.h"
#include "ui/linux/linux_ui.h"
#include "ui/linux/linux_ui_factory.h"
#endif

namespace electron::api {

gin::WrapperInfo NativeTheme::kWrapperInfo =
    electron::MakeWrapperInfo(electron::kElectronNativeTheme);

NativeTheme::NativeTheme(v8::Isolate* isolate, ui::NativeTheme* ui_theme)
    : ui_theme_(ui_theme) {
  ui_theme_->AddObserver(this);
  MicrotasksRunner::AddWrappableObserver(this);
#if BUILDFLAG(IS_WIN)
  std::ignore = hkcu_themes_regkey_.Open(HKEY_CURRENT_USER,
                                         L"Software\\Microsoft\\Windows\\"
                                         L"CurrentVersion\\Themes\\Personalize",
                                         KEY_READ);
#endif
}

NativeTheme::~NativeTheme() = default;

void NativeTheme::OnBeforeMicrotasksRunnerDispose() {
  ui_theme_->RemoveObserver(this);
  weak_factory_.Invalidate();
}

void NativeTheme::OnNativeThemeUpdatedOnUI() {
#if BUILDFLAG(IS_WIN)
  if (hkcu_themes_regkey_.Valid()) {
    DWORD system_uses_light_theme = 1;
    hkcu_themes_regkey_.ReadValueDW(L"SystemUsesLightTheme",
                                    &system_uses_light_theme);
    bool system_dark_mode_enabled = (system_uses_light_theme == 0);
    should_use_dark_colors_for_system_integrated_ui_ =
        std::make_optional<bool>(system_dark_mode_enabled);
  }
#endif
  Emit("updated");
}

void NativeTheme::OnNativeThemeUpdated(ui::NativeTheme* theme) {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  content::GetUIThreadTaskRunner({})->PostTask(
      FROM_HERE,
      base::BindOnce(&NativeTheme::OnNativeThemeUpdatedOnUI,
                     gin::WrapPersistent(weak_factory_.GetWeakCell(
                         isolate->GetCppHeap()->GetAllocationHandle()))));
}

void NativeTheme::SetThemeSource(ThemeSource override) {
  theme_source_ = override;
#if BUILDFLAG(IS_MAC)
  // Chromium reads the system value from NSApp's appearance, so set that first.
  UpdateMacOSAppearanceForOverrideValue(override);
#endif
  switch (override) {
    case ThemeSource::kForcedDark:
      ui::NativeTheme::SetPreferredColorSchemeOverride(
          ui::NativeTheme::PreferredColorScheme::kDark);
      break;
    case ThemeSource::kForcedLight:
      ui::NativeTheme::SetPreferredColorSchemeOverride(
          ui::NativeTheme::PreferredColorScheme::kLight);
      break;
    case ThemeSource::kSystem:
      ui::NativeTheme::SetPreferredColorSchemeOverride(
          system_color_scheme_override_);
      break;
  }
#if BUILDFLAG(IS_LINUX)
  UpdateGtkDarkThemeOverride();
#endif
}

#if BUILDFLAG(IS_LINUX)
// The menu bar, menus and GTK dialogs take their colors from the GTK theme,
// which the preferred color scheme override does not reach.
void NativeTheme::UpdateGtkDarkThemeOverride() {
  std::optional<bool> prefer_dark;
  switch (theme_source_) {
    case ThemeSource::kForcedDark:
      prefer_dark = true;
      break;
    case ThemeSource::kForcedLight:
      prefer_dark = false;
      break;
    case ThemeSource::kSystem:
      break;
  }
  if (auto* gtk_theme = ui::GetLinuxUiTheme(ui::SystemTheme::kGtk)) {
    gtk_theme->SetDarkThemeOverride(prefer_dark);
    return;
  }
  // GTK is initialized once the message loop runs, after an app can first set
  // themeSource. Try once more then; GTK may also be unavailable.
  if (gtk_override_pending_)
    return;
  gtk_override_pending_ = true;
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  content::GetUIThreadTaskRunner({})->PostTask(
      FROM_HERE,
      base::BindOnce(&NativeTheme::ApplyPendingGtkDarkThemeOverride,
                     gin::WrapPersistent(weak_factory_.GetWeakCell(
                         isolate->GetCppHeap()->GetAllocationHandle()))));
}

void NativeTheme::ApplyPendingGtkDarkThemeOverride() {
  gtk_override_pending_ = false;
  if (ui::GetLinuxUiTheme(ui::SystemTheme::kGtk))
    UpdateGtkDarkThemeOverride();
}
#endif

NativeTheme::ThemeSource NativeTheme::GetThemeSource() const {
  return theme_source_;
}

bool NativeTheme::ShouldUseDarkColors() {
  return ui_theme_->preferred_color_scheme() ==
         ui::NativeTheme::PreferredColorScheme::kDark;
}

bool NativeTheme::ShouldUseHighContrastColors() {
  return ui_theme_->preferred_contrast() ==
         ui::NativeTheme::PreferredContrast::kMore;
}

bool NativeTheme::ShouldUseDarkColorsForSystemIntegratedUI() {
  return should_use_dark_colors_for_system_integrated_ui_.value_or(
      ShouldUseDarkColors());
}

bool NativeTheme::InForcedColorsMode() {
  return ui_theme_->forced_colors() !=
         ui::ColorProviderKey::ForcedColors::kNone;
}

bool NativeTheme::GetPrefersReducedTransparency() {
  return ui_theme_->prefers_reduced_transparency();
}

#if BUILDFLAG(IS_MAC)
const CFStringRef WhiteOnBlack = CFSTR("whiteOnBlack");
const CFStringRef UniversalAccessDomain = CFSTR("com.apple.universalaccess");
#endif

// TODO(MarshallOfSound): Implement for Linux
bool NativeTheme::ShouldUseInvertedColorScheme() {
#if BUILDFLAG(IS_MAC)
  CFPreferencesAppSynchronize(UniversalAccessDomain);
  Boolean keyExistsAndHasValidFormat = false;
  Boolean is_inverted = CFPreferencesGetAppBooleanValue(
      WhiteOnBlack, UniversalAccessDomain, &keyExistsAndHasValidFormat);
  if (!keyExistsAndHasValidFormat)
    return false;
  return is_inverted;
#else
  return ui_theme_->forced_colors() !=
             ui::ColorProviderKey::ForcedColors::kNone &&
         ui_theme_->preferred_color_scheme() ==
             ui::NativeTheme::PreferredColorScheme::kDark;
#endif
}

// static
NativeTheme* NativeTheme::Create(v8::Isolate* isolate) {
  static base::NoDestructor<cppgc::Persistent<NativeTheme>> instance([isolate] {
    return cppgc::Persistent<NativeTheme>(
        cppgc::MakeGarbageCollected<NativeTheme>(
            isolate->GetCppHeap()->GetAllocationHandle(), isolate,
            ui::NativeTheme::GetInstanceForNativeUi()));
  }());
  return instance->Get();
}

gin::ObjectTemplateBuilder NativeTheme::GetObjectTemplateBuilder(
    v8::Isolate* isolate) {
  return gin_helper::EventEmitterMixin<NativeTheme>::GetObjectTemplateBuilder(
             isolate)
      .SetProperty("shouldUseDarkColors", &NativeTheme::ShouldUseDarkColors)
      .SetProperty("themeSource", &NativeTheme::GetThemeSource,
                   &NativeTheme::SetThemeSource)
      .SetProperty("shouldUseHighContrastColors",
                   &NativeTheme::ShouldUseHighContrastColors)
      .SetProperty("shouldUseDarkColorsForSystemIntegratedUI",
                   &NativeTheme::ShouldUseDarkColorsForSystemIntegratedUI)
      .SetProperty("shouldUseInvertedColorScheme",
                   &NativeTheme::ShouldUseInvertedColorScheme)
      .SetProperty("inForcedColorsMode", &NativeTheme::InForcedColorsMode)
      .SetProperty("prefersReducedTransparency",
                   &NativeTheme::GetPrefersReducedTransparency)
#if BUILDFLAG(IS_MAC)
      .SetProperty("shouldDifferentiateWithoutColor",
                   &NativeTheme::ShouldDifferentiateWithoutColor)
#endif
      ;
}

const gin::WrapperInfo* NativeTheme::wrapper_info() const {
  return &kWrapperInfo;
}

const char* NativeTheme::GetHumanReadableName() const {
  return "Electron / NativeTheme";
}

void NativeTheme::Trace(cppgc::Visitor* visitor) const {
  gin::Wrappable<NativeTheme>::Trace(visitor);
  visitor->Trace(weak_factory_);
}

}  // namespace electron::api

namespace {

using electron::api::NativeTheme;

void Initialize(v8::Local<v8::Object> exports,
                v8::Local<v8::Value> unused,
                v8::Local<v8::Context> context,
                void* priv) {
  v8::Isolate* const isolate = electron::JavascriptEnvironment::GetIsolate();
  gin::Dictionary dict{isolate, exports};
  dict.Set("nativeTheme", NativeTheme::Create(isolate));
}

}  // namespace

namespace gin {

v8::Local<v8::Value> Converter<NativeTheme::ThemeSource>::ToV8(
    v8::Isolate* isolate,
    const NativeTheme::ThemeSource& val) {
  switch (val) {
    case NativeTheme::ThemeSource::kForcedDark:
      return ConvertToV8(isolate, "dark");
    case NativeTheme::ThemeSource::kForcedLight:
      return ConvertToV8(isolate, "light");
    case NativeTheme::ThemeSource::kSystem:
    default:
      return ConvertToV8(isolate, "system");
  }
}

bool Converter<NativeTheme::ThemeSource>::FromV8(
    v8::Isolate* isolate,
    v8::Local<v8::Value> val,
    NativeTheme::ThemeSource* out) {
  std::string theme_source;
  if (ConvertFromV8(isolate, val, &theme_source)) {
    if (theme_source == "dark") {
      *out = NativeTheme::ThemeSource::kForcedDark;
    } else if (theme_source == "light") {
      *out = NativeTheme::ThemeSource::kForcedLight;
    } else if (theme_source == "system") {
      *out = NativeTheme::ThemeSource::kSystem;
    } else {
      return false;
    }
    return true;
  }
  return false;
}

}  // namespace gin

NODE_LINKED_BINDING_CONTEXT_AWARE(electron_browser_native_theme, Initialize)
