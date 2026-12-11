// Copyright (c) 2014 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/api/electron_api_web_contents.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/auto_reset.h"
#include "base/base64.h"
#include "base/command_line.h"
#include "base/containers/fixed_flat_map.h"
#include "base/containers/flat_set.h"
#include "base/containers/id_map.h"
#include "base/containers/map_util.h"
#include "base/environment.h"
#include "base/files/file_util.h"
#include "base/functional/callback_helpers.h"
#include "base/json/json_reader.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/numerics/safe_conversions.h"
#include "base/power_monitor/power_monitor.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/current_thread.h"
#include "base/task/sequenced_task_runner.h"
#include "base/threading/scoped_blocking_call.h"
#include "base/timer/elapsed_timer.h"
#include "base/unguessable_token.h"
#include "base/values.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/devtools/devtools_eye_dropper.h"
#include "chrome/browser/picture_in_picture/picture_in_picture_window_manager.h"
#include "chrome/browser/ui/exclusive_access/exclusive_access_manager.h"
#include "chrome/browser/ui/views/eye_dropper/eye_dropper.h"
#include "chrome/common/pref_names.h"
#include "components/embedder_support/user_agent_utils.h"
#include "components/input/input_constants.h"
#include "components/input/input_router.h"
#include "components/input/native_web_keyboard_event.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "components/security_state/content/content_utils.h"
#include "components/security_state/core/security_state.h"
#include "content/browser/renderer_host/frame_tree_node.h"  // nogncheck
#include "content/browser/renderer_host/navigation_controller_impl.h"  // nogncheck
#include "content/browser/renderer_host/render_frame_host_impl.h"  // nogncheck
#include "content/browser/renderer_host/render_frame_host_manager.h"  // nogncheck
#include "content/browser/renderer_host/render_widget_host_impl.h"  // nogncheck
#include "content/browser/renderer_host/render_widget_host_view_base.h"  // nogncheck
#include "content/browser/web_contents/web_contents_impl.h"  // nogncheck
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/child_process_security_policy.h"
#include "content/public/browser/context_menu_params.h"
#include "content/public/browser/desktop_media_id.h"
#include "content/public/browser/desktop_streams_registry.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/download_manager.h"
#include "content/public/browser/download_request_utils.h"
#include "content/public/browser/file_select_listener.h"
#include "content/public/browser/keyboard_event_processing_result.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_details.h"
#include "content/public/browser/navigation_discard_reason.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_entry_restore_context.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/render_view_host.h"
#include "content/public/browser/render_widget_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/service_worker_context.h"
#include "content/public/browser/site_instance.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/visibility.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/child_process_id.h"
#include "content/public/common/page_visibility_state.h"
#include "content/public/common/referrer_type_converters.h"
#include "content/public/common/result_codes.h"
#include "content/public/common/url_constants.h"
#include "electron/buildflags/buildflags.h"
#include "electron/mas.h"
#include "gin/arguments.h"
#include "gin/data_object_builder.h"
#include "gin/dictionary.h"
#include "gin/object_template_builder.h"
#include "gin/persistent.h"
#include "media/base/mime_util.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "mojo/public/cpp/bindings/associated_remote.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/platform/platform_handle.h"
#include "mojo/public/cpp/system/platform_handle.h"
#include "net/base/net_errors.h"
#include "printing/buildflags/buildflags.h"
#include "services/network/public/cpp/web_sandbox_flags.h"
#include "services/network/public/mojom/web_sandbox_flags.mojom-shared.h"
#include "services/resource_coordinator/public/cpp/memory_instrumentation/memory_instrumentation.h"
#include "services/service_manager/public/cpp/interface_provider.h"
#include "shell/browser/api/electron_api_app.h"
#include "shell/browser/api/electron_api_browser_window.h"
#include "shell/browser/api/electron_api_debugger.h"
#include "shell/browser/api/electron_api_session.h"
#include "shell/browser/api/electron_api_web_frame_main.h"
#include "shell/browser/api/frame_subscriber.h"
#include "shell/browser/api/load_url_promises.h"
#include "shell/browser/api/message_port.h"
#include "shell/browser/api/save_page_handler.h"
#include "shell/browser/browser.h"
#include "shell/browser/child_web_contents_tracker.h"
#include "shell/browser/electron_autofill_driver_factory.h"
#include "shell/browser/electron_browser_client.h"
#include "shell/browser/electron_browser_context.h"
#include "shell/browser/electron_browser_main_parts.h"
#include "shell/browser/electron_navigation_throttle.h"
#include "shell/browser/electron_permission_manager.h"
#include "shell/browser/file_select_helper.h"
#include "shell/browser/file_system_access/file_system_access_web_contents_helper.h"
#include "shell/browser/microtasks_runner.h"
#include "shell/browser/native_window.h"
#include "shell/browser/osr/osr_render_widget_host_view.h"
#include "shell/browser/osr/osr_web_contents_view.h"
#include "shell/browser/renderer_startup_data.h"
#include "shell/browser/session_preferences.h"
#include "shell/browser/ui/devtools_context_menu.h"
#include "shell/browser/ui/drag_util.h"
#include "shell/browser/ui/draggable_region_debugger.h"
#include "shell/browser/ui/file_dialog.h"
#include "shell/browser/ui/inspectable_web_contents.h"
#include "shell/browser/ui/inspectable_web_contents_view.h"
#include "shell/browser/web_contents_permission_helper.h"
#include "shell/browser/web_contents_preferences.h"
#include "shell/browser/web_contents_zoom_controller.h"
#include "shell/browser/web_view_guest_delegate.h"
#include "shell/browser/web_view_manager.h"
#include "shell/common/api/api.mojom.h"
#include "shell/common/api/electron_api_native_image.h"
#include "shell/common/api/electron_bindings.h"
#include "shell/common/asar/asar_util.h"
#include "shell/common/color_util.h"
#include "shell/common/electron_constants.h"
#include "shell/common/gin_converters/base_converter.h"
#include "shell/common/gin_converters/blink_converter.h"
#include "shell/common/gin_converters/callback_converter.h"
#include "shell/common/gin_converters/content_converter.h"
#include "shell/common/gin_converters/file_path_converter.h"
#include "shell/common/gin_converters/frame_converter.h"
#include "shell/common/gin_converters/gfx_converter.h"
#include "shell/common/gin_converters/gurl_converter.h"
#include "shell/common/gin_converters/image_converter.h"
#include "shell/common/gin_converters/net_converter.h"
#include "shell/common/gin_converters/optional_converter.h"
#include "shell/common/gin_converters/osr_converter.h"
#include "shell/common/gin_converters/serialized_value_converter.h"
#include "shell/common/gin_converters/value_converter.h"
#include "shell/common/gin_helper/destroyable.h"
#include "shell/common/gin_helper/dictionary.h"
#include "shell/common/gin_helper/error_thrower.h"
#include "shell/common/gin_helper/handle.h"
#include "shell/common/gin_helper/object_template_builder.h"
#include "shell/common/gin_helper/promise.h"
#include "shell/common/gin_helper/reply_channel.h"
#include "shell/common/gin_helper/wrappable_pointer_tags.h"
#include "shell/common/language_util.h"
#include "shell/common/node_includes.h"
#include "shell/common/node_util.h"
#include "shell/common/options_switches.h"
#include "shell/common/thread_restrictions.h"
#include "shell/common/v8_util.h"
#include "storage/browser/file_system/isolated_context.h"
#include "third_party/blink/public/common/associated_interfaces/associated_interface_provider.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/common/messaging/transferable_message_mojom_traits.h"
#include "third_party/blink/public/common/page/page_zoom.h"
#include "third_party/blink/public/common/peerconnection/webrtc_ip_handling_policy.h"
#include "third_party/blink/public/common/tokens/tokens.h"
#include "third_party/blink/public/mojom/devtools/console_message.mojom.h"
#include "third_party/blink/public/mojom/frame/find_in_page.mojom.h"
#include "third_party/blink/public/mojom/frame/fullscreen.mojom.h"
#include "third_party/blink/public/mojom/messaging/transferable_message.mojom.h"
#include "third_party/blink/public/mojom/renderer_preferences.mojom.h"
#include "ui/accessibility/platform/ax_platform.h"
#include "ui/base/cursor/cursor.h"
#include "ui/base/cursor/mojom/cursor_type.mojom-shared.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/events/base_event_utils.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"
#include "url/url_constants.h"
#include "v8/include/cppgc/allocation.h"
#include "v8/include/v8-cppgc.h"

#if BUILDFLAG(IS_MAC)
#include "ui/base/cocoa/defaults_utils.h"
#endif

#if BUILDFLAG(IS_LINUX)
#include "ui/linux/linux_ui.h"
#endif

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)
#include "ui/aura/client/focus_client.h"
#include "ui/aura/window.h"
#include "ui/gfx/font_render_params.h"
#endif

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
#include "extensions/browser/script_executor.h"
#include "extensions/browser/view_type_utils.h"
#include "extensions/common/mojom/view_type.mojom.h"
#include "shell/browser/extensions/electron_extension_web_contents_observer.h"
#endif

#if BUILDFLAG(ENABLE_PRINTING)
#include "chrome/browser/printing/print_view_manager_base.h"
#include "components/printing/browser/print_composite_client.h"
#include "components/printing/browser/print_manager_utils.h"
#include "printing/mojom/print.mojom.h"  // nogncheck
#include "printing/print_job_constants.h"
#include "shell/browser/api/electron_api_printing.h"
#include "shell/browser/printing/print_to_pdf.h"
#include "shell/browser/printing/print_view_manager_electron.h"
#include "shell/browser/printing/printing_utils.h"

#if BUILDFLAG(IS_WIN)
#include "printing/backend/win_helper.h"
#endif
#endif  // BUILDFLAG(ENABLE_PRINTING)

#if BUILDFLAG(ENABLE_PLUGINS)
#include "content/public/browser/plugin_service.h"
#endif

#if !IS_MAS_BUILD()
#include "chrome/browser/hang_monitor/hang_crash_dump.h"  // nogncheck
#endif

namespace gin {

#if BUILDFLAG(ENABLE_PRINTING)
template <>
struct Converter<printing::mojom::MarginType> {
  static bool FromV8(v8::Isolate* isolate,
                     v8::Local<v8::Value> val,
                     printing::mojom::MarginType* out) {
    using Val = printing::mojom::MarginType;
    static constexpr auto Lookup =
        base::MakeFixedFlatMap<std::string_view, Val>({
            {"custom", Val::kCustomMargins},
            {"default", Val::kDefaultMargins},
            {"none", Val::kNoMargins},
            {"printableArea", Val::kPrintableAreaMargins},
        });
    return FromV8WithLookup(isolate, val, Lookup, out);
  }
};

template <>
struct Converter<printing::mojom::DuplexMode> {
  static bool FromV8(v8::Isolate* isolate,
                     v8::Local<v8::Value> val,
                     printing::mojom::DuplexMode* out) {
    using Val = printing::mojom::DuplexMode;
    static constexpr auto Lookup =
        base::MakeFixedFlatMap<std::string_view, Val>({
            {"longEdge", Val::kLongEdge},
            {"shortEdge", Val::kShortEdge},
            {"simplex", Val::kSimplex},
        });
    return FromV8WithLookup(isolate, val, Lookup, out);
  }
};

#endif

template <>
struct Converter<WindowOpenDisposition> {
  static v8::Local<v8::Value> ToV8(v8::Isolate* isolate,
                                   WindowOpenDisposition val) {
    std::string_view disposition = "other";
    switch (val) {
      case WindowOpenDisposition::kCurrentTab:
        disposition = "default";
        break;
      case WindowOpenDisposition::kNewForegroundTab:
        disposition = "foreground-tab";
        break;
      case WindowOpenDisposition::kNewBackgroundTab:
        disposition = "background-tab";
        break;
      case WindowOpenDisposition::kNewPopup:
      case WindowOpenDisposition::kNewWindow:
        disposition = "new-window";
        break;
      case WindowOpenDisposition::kNewPictureInPicture:
        disposition = "new-picture-in-picture";
        break;
      case WindowOpenDisposition::kSaveToDisk:
        disposition = "save-to-disk";
        break;
      default:
        break;
    }
    return gin::ConvertToV8(isolate, disposition);
  }
};

template <>
struct Converter<content::JavaScriptDialogType> {
  static v8::Local<v8::Value> ToV8(v8::Isolate* isolate,
                                   content::JavaScriptDialogType val) {
    switch (val) {
      case content::JAVASCRIPT_DIALOG_TYPE_ALERT:
        return gin::ConvertToV8(isolate, "alert");
      case content::JAVASCRIPT_DIALOG_TYPE_CONFIRM:
        return gin::ConvertToV8(isolate, "confirm");
      case content::JAVASCRIPT_DIALOG_TYPE_PROMPT:
        return gin::ConvertToV8(isolate, "prompt");
    }
  }
};

template <>
struct Converter<content::SavePageType> {
  static bool FromV8(v8::Isolate* isolate,
                     v8::Local<v8::Value> val,
                     content::SavePageType* out) {
    using Val = content::SavePageType;
    static constexpr auto Lookup =
        base::MakeFixedFlatMap<std::string_view, Val>({
            {"htmlcomplete", Val::SAVE_PAGE_TYPE_AS_COMPLETE_HTML},
            {"htmlonly", Val::SAVE_PAGE_TYPE_AS_ONLY_HTML},
            {"mhtml", Val::SAVE_PAGE_TYPE_AS_MHTML},
        });
    return FromV8WithLowerLookup(isolate, val, Lookup, out);
  }
};

template <>
struct Converter<electron::api::WebContents::Type> {
  static v8::Local<v8::Value> ToV8(v8::Isolate* isolate,
                                   electron::api::WebContents::Type val) {
    using Type = electron::api::WebContents::Type;
    std::string_view type;
    switch (val) {
      case Type::kBackgroundPage:
        type = "backgroundPage";
        break;
      case Type::kBrowserWindow:
        type = "window";
        break;
      case Type::kBrowserView:
        type = "browserView";
        break;
      case Type::kRemote:
        type = "remote";
        break;
      case Type::kWebView:
        type = "webview";
        break;
      case Type::kOffScreen:
        type = "offscreen";
        break;
      default:
        break;
    }
    return gin::ConvertToV8(isolate, type);
  }

  static bool FromV8(v8::Isolate* isolate,
                     v8::Local<v8::Value> val,
                     electron::api::WebContents::Type* out) {
    using Val = electron::api::WebContents::Type;
    static constexpr auto Lookup =
        base::MakeFixedFlatMap<std::string_view, Val>({
            {"backgroundPage", Val::kBackgroundPage},
            {"browserView", Val::kBrowserView},
            {"offscreen", Val::kOffScreen},
            {"webview", Val::kWebView},
        });
    return FromV8WithLookup(isolate, val, Lookup, out);
  }
};

template <>
struct Converter<scoped_refptr<content::DevToolsAgentHost>> {
  static v8::Local<v8::Value> ToV8(
      v8::Isolate* isolate,
      const scoped_refptr<content::DevToolsAgentHost>& val) {
    gin_helper::Dictionary dict(isolate, v8::Object::New(isolate));
    dict.Set("id", val->GetId());
    dict.Set("url", val->GetURL().spec());
    return dict.GetHandle();
  }
};

template <>
struct Converter<content::NavigationEntry*> {
  static bool FromV8(v8::Isolate* isolate,
                     v8::Local<v8::Value> val,
                     content::NavigationEntry** out) {
    gin_helper::Dictionary dict;
    if (!gin::ConvertFromV8(isolate, val, &dict))
      return false;

    std::string url_str;
    std::string title;
    std::string encoded_page_state;
    GURL url;

    if (!dict.Get("url", &url) || !dict.Get("title", &title))
      return false;

    auto entry = content::NavigationEntry::Create();
    entry->SetURL(url);
    entry->SetTitle(base::UTF8ToUTF16(title));

    // Handle optional page state
    if (dict.Get("pageState", &encoded_page_state)) {
      std::string decoded_page_state;
      if (base::Base64Decode(encoded_page_state, &decoded_page_state)) {
        auto restore_context = content::NavigationEntryRestoreContext::Create();

        auto page_state =
            blink::PageState::CreateFromEncodedData(decoded_page_state);
        if (!page_state.IsValid())
          return false;

        entry->SetPageState(page_state, restore_context.get());
      }
    }

    *out = entry.release();
    return true;
  }

  static v8::Local<v8::Value> ToV8(v8::Isolate* isolate,
                                   content::NavigationEntry* entry) {
    if (!entry) {
      return v8::Null(isolate);
    }
    gin_helper::Dictionary dict = gin_helper::Dictionary::CreateEmpty(isolate);
    dict.Set("url", entry->GetURL().spec());
    dict.Set("title", entry->GetTitleForDisplay());

    // Page state saves scroll position and values of any form fields
    const blink::PageState& page_state = entry->GetPageState();
    if (page_state.IsValid()) {
      std::string encoded_data = base::Base64Encode(page_state.ToEncodedData());
      dict.Set("pageState", encoded_data);
    }

    return dict.GetHandle();
  }
};

}  // namespace gin

namespace electron::api {

namespace {

// Global toggle for disabling draggable regions checks.
bool g_disable_draggable_regions = false;

// Number of WebContents with caret browsing enabled.
int g_caret_browsing_count = 0;

void AdjustCaretBrowsingCount(int delta) {
  // g_caret_browsing_count should never be negative. This shouldn't be
  // possible, but it's cheap to ensure and log in dev.
  DCHECK_GE(g_caret_browsing_count + delta, 0);
  g_caret_browsing_count = std::max(0, g_caret_browsing_count + delta);
  const bool any_enabled = g_caret_browsing_count > 0;
  ui::AXPlatform::GetInstance().SetCaretBrowsingState(any_enabled);
}

#if BUILDFLAG(ENABLE_PRINTING)
// Constants we use for printing.
constexpr char kFrom[] = "from";
constexpr char kTo[] = "to";
constexpr char kUseDefaultPrinterPageSize[] = "usePrinterDefaultPageSize";
constexpr char kSilent[] = "silent";
constexpr char kHeader[] = "header";
constexpr char kFooter[] = "footer";
constexpr char kPageRanges[] = "pageRanges";
constexpr char kMediaSize[] = "mediaSize";
constexpr char kDpi[] = "dpi";
constexpr char kMarginType[] = "marginType";
constexpr char kMargins[] = "margins";
constexpr char kPrintBackground[] = "printBackground";
constexpr char kDuplexMode[] = "duplexMode";

constexpr char kDpiHorizontal[] = "horizontal";
constexpr char kDpiVertical[] = "vertical";

struct StockMediaSize {
  std::string_view key;  // webContents.print()'s pageSize name
  std::string_view name;
  int width_um;
  int height_um;
};
constexpr StockMediaSize kStockMediaSizes[] = {
    {"Letter", "NA_LETTER", 215900, 279400},
    {"Legal", "NA_LEGAL", 215900, 355600},
    {"Tabloid", "NA_LEDGER", 279400, 431800},
    {"A0", "ISO_A0", 841000, 1189000},
    {"A1", "ISO_A1", 594000, 841000},
    {"A2", "ISO_A2", 420000, 594000},
    {"A3", "ISO_A3", 297000, 420000},
    {"A4", "ISO_A4", 210000, 297000},
    {"A5", "ISO_A5", 148000, 210000},
    {"A6", "ISO_A6", 105000, 148000},
};

// The keys are the ones the JS implementation always sent; Chromium reads the
// sizes and imageable area (print_settings_conversion.cc).
// A JS number as it used to arrive through base::Value: an int if it is
// one, a double otherwise, and absent if not finite.
void SetNumber(base::DictValue& dict, std::string_view key, double value) {
  if (!std::isfinite(value))
    return;
  if (base::IsValueInRangeForNumericType<int>(value) &&
      value == static_cast<int>(value)) {
    dict.Set(key, static_cast<int>(value));
  } else {
    dict.Set(key, value);
  }
}

base::DictValue MediaSizeDict(std::string_view name,
                              std::string_view display_name,
                              double width_um,
                              double height_um) {
  base::DictValue dict;
  dict.Set("name", name);
  dict.Set("custom_display_name", display_name);
  SetNumber(dict, printing::kSettingMediaSizeHeightMicrons, height_um);
  SetNumber(dict, printing::kSettingMediaSizeWidthMicrons, width_um);
  dict.Set(printing::kSettingsImageableAreaLeftMicrons, 0);
  dict.Set(printing::kSettingsImageableAreaBottomMicrons, 0);
  SetNumber(dict, printing::kSettingsImageableAreaRightMicrons, width_um);
  SetNumber(dict, printing::kSettingsImageableAreaTopMicrons, height_um);
  return dict;
}

// webContents.print()'s pageSize option as a print-settings media size: one
// of the stock names, or {width, height} in microns. nullopt (having thrown)
// if invalid.
std::optional<base::DictValue> MediaSizeFromPageSize(
    v8::Isolate* isolate,
    v8::Local<v8::Value> page_size) {
  gin_helper::ErrorThrower thrower(isolate);
  if (page_size->IsNull()) {
    // What `pageSize.height` threw.
    thrower.ThrowTypeError("Cannot read properties of null (reading 'height')");
    return std::nullopt;
  }
  if (page_size->IsString()) {
    std::string name = gin::V8ToString(isolate, page_size);
    for (const StockMediaSize& stock : kStockMediaSizes) {
      if (stock.key == name) {
        return MediaSizeDict(stock.name, stock.key, stock.width_um,
                             stock.height_um);
      }
    }
  } else if (page_size->IsObject() && !page_size->IsFunction()) {
    v8::Local<v8::Context> context = isolate->GetCurrentContext();
    v8::Local<v8::Object> size = page_size.As<v8::Object>();
    // `!pageSize.height || !pageSize.width`, read in that order.
    v8::Local<v8::Value> height_value;
    v8::Local<v8::Value> width_value;
    if (!size->Get(context, gin::StringToV8(isolate, "height"))
             .ToLocal(&height_value)) {
      return std::nullopt;
    }
    if (height_value->BooleanValue(isolate) &&
        !size->Get(context, gin::StringToV8(isolate, "width"))
             .ToLocal(&width_value)) {
      return std::nullopt;
    }
    if (width_value.IsEmpty() || !width_value->BooleanValue(isolate)) {
      thrower.ThrowError(
          "height and width properties are required for pageSize");
      return std::nullopt;
    }
    // Microns; Chromium needs at least one point (printing/units.h), i.e.
    // more than 352 of them, or printing silently fails.
    double height;
    double width;
    if (!height_value->NumberValue(context).To(&height) ||
        !width_value->NumberValue(context).To(&width)) {
      return std::nullopt;
    }
    height = std::ceil(height);
    width = std::ceil(width);
    if (!(height > 352 && width > 352)) {
      thrower.ThrowRangeError(
          "height and width properties must be minimum 352 microns.");
      return std::nullopt;
    }
    return MediaSizeDict("CUSTOM", "Custom", width, height);
  }
  v8::Local<v8::String> as_string;
  if (page_size->ToString(isolate->GetCurrentContext()).ToLocal(&as_string)) {
    thrower.ThrowError(base::StrCat(
        {"Unsupported pageSize: ", gin::V8ToString(isolate, as_string)}));
  }
  return std::nullopt;
}
#endif  // BUILDFLAG(ENABLE_PRINTING)

constexpr std::string_view CursorTypeToString(
    ui::mojom::CursorType cursor_type) {
  switch (cursor_type) {
    case ui::mojom::CursorType::kPointer:
      return "pointer";
    case ui::mojom::CursorType::kCross:
      return "crosshair";
    case ui::mojom::CursorType::kHand:
      return "hand";
    case ui::mojom::CursorType::kIBeam:
      return "text";
    case ui::mojom::CursorType::kWait:
      return "wait";
    case ui::mojom::CursorType::kHelp:
      return "help";
    case ui::mojom::CursorType::kEastResize:
      return "e-resize";
    case ui::mojom::CursorType::kNorthResize:
      return "n-resize";
    case ui::mojom::CursorType::kNorthEastResize:
      return "ne-resize";
    case ui::mojom::CursorType::kNorthWestResize:
      return "nw-resize";
    case ui::mojom::CursorType::kSouthResize:
      return "s-resize";
    case ui::mojom::CursorType::kSouthEastResize:
      return "se-resize";
    case ui::mojom::CursorType::kSouthWestResize:
      return "sw-resize";
    case ui::mojom::CursorType::kWestResize:
      return "w-resize";
    case ui::mojom::CursorType::kNorthSouthResize:
      return "ns-resize";
    case ui::mojom::CursorType::kEastWestResize:
      return "ew-resize";
    case ui::mojom::CursorType::kNorthEastSouthWestResize:
      return "nesw-resize";
    case ui::mojom::CursorType::kNorthWestSouthEastResize:
      return "nwse-resize";
    case ui::mojom::CursorType::kColumnResize:
      return "col-resize";
    case ui::mojom::CursorType::kRowResize:
      return "row-resize";
    case ui::mojom::CursorType::kMiddlePanning:
      return "m-panning";
    case ui::mojom::CursorType::kMiddlePanningVertical:
      return "m-panning-vertical";
    case ui::mojom::CursorType::kMiddlePanningHorizontal:
      return "m-panning-horizontal";
    case ui::mojom::CursorType::kEastPanning:
      return "e-panning";
    case ui::mojom::CursorType::kNorthPanning:
      return "n-panning";
    case ui::mojom::CursorType::kNorthEastPanning:
      return "ne-panning";
    case ui::mojom::CursorType::kNorthWestPanning:
      return "nw-panning";
    case ui::mojom::CursorType::kSouthPanning:
      return "s-panning";
    case ui::mojom::CursorType::kSouthEastPanning:
      return "se-panning";
    case ui::mojom::CursorType::kSouthWestPanning:
      return "sw-panning";
    case ui::mojom::CursorType::kWestPanning:
      return "w-panning";
    case ui::mojom::CursorType::kMove:
      return "move";
    case ui::mojom::CursorType::kVerticalText:
      return "vertical-text";
    case ui::mojom::CursorType::kCell:
      return "cell";
    case ui::mojom::CursorType::kContextMenu:
      return "context-menu";
    case ui::mojom::CursorType::kAlias:
      return "alias";
    case ui::mojom::CursorType::kProgress:
      return "progress";
    case ui::mojom::CursorType::kNoDrop:
      return "nodrop";
    case ui::mojom::CursorType::kCopy:
      return "copy";
    case ui::mojom::CursorType::kNone:
      return "none";
    case ui::mojom::CursorType::kNotAllowed:
      return "not-allowed";
    case ui::mojom::CursorType::kZoomIn:
      return "zoom-in";
    case ui::mojom::CursorType::kZoomOut:
      return "zoom-out";
    case ui::mojom::CursorType::kGrab:
      return "grab";
    case ui::mojom::CursorType::kGrabbing:
      return "grabbing";
    case ui::mojom::CursorType::kCustom:
      return "custom";
    case ui::mojom::CursorType::kNull:
      return "null";
    case ui::mojom::CursorType::kDndNone:
      return "drag-drop-none";
    case ui::mojom::CursorType::kDndMove:
      return "drag-drop-move";
    case ui::mojom::CursorType::kDndCopy:
      return "drag-drop-copy";
    case ui::mojom::CursorType::kDndLink:
      return "drag-drop-link";
    case ui::mojom::CursorType::kNorthSouthNoResize:
      return "ns-no-resize";
    case ui::mojom::CursorType::kEastWestNoResize:
      return "ew-no-resize";
    case ui::mojom::CursorType::kNorthEastSouthWestNoResize:
      return "nesw-no-resize";
    case ui::mojom::CursorType::kNorthWestSouthEastNoResize:
      return "nwse-no-resize";
    default:
      return "default";
  }
}

// Refs
// https://source.chromium.org/chromium/chromium/src/+/main:components/page_content_annotations/content/page_context_fetcher.cc;l=206-223;drc=376a51732fd3b17b83451ceb93eea7ad07204798
std::string_view CopyFromSurfaceErrorToString(
    content::CopyFromSurfaceError error) {
  switch (error) {
    case content::CopyFromSurfaceError::kUnknown:
      return "Unknown";
    case content::CopyFromSurfaceError::kNotImplemented:
      return "Not implemented";
    case content::CopyFromSurfaceError::kFrameGone:
      return "Frame Gone";
    case content::CopyFromSurfaceError::kTimeout:
      return "Timeout";
    case content::CopyFromSurfaceError::kEmbeddingTokenChanged:
      return "EmbeddingTokenChanged";
    case content::CopyFromSurfaceError::kVizSentEmptyBitmap:
      return "VizSentEmptyBitmap";
    case content::CopyFromSurfaceError::kUnknownVizError:
      return "UnknownVizError";
  }
}

using WebContentsMap = base::IDMap<cppgc::WeakPersistent<WebContents>>;

WebContentsMap& GetAllWebContents() {
  static base::NoDestructor<WebContentsMap> s_all_web_contents;
  return *s_all_web_contents;
}

void OnCapturePageDone(gin_helper::Promise<gfx::Image> promise,
                       base::ScopedClosureRunner capture_handle,
                       float scale_factor,
                       const content::CopyFromSurfaceResult& result) {
  auto ui_task_runner = content::GetUIThreadTaskRunner({});
  if (!ui_task_runner->RunsTasksInCurrentSequence()) {
    ui_task_runner->PostTask(
        FROM_HERE,
        base::BindOnce(&OnCapturePageDone, std::move(promise),
                       std::move(capture_handle), scale_factor, result));
    return;
  }

  if (!result.has_value()) {
    promise.RejectWithErrorMessage(
        CopyFromSurfaceErrorToString(result.error()));
    capture_handle.RunAndReset();
    return;
  }

  promise.Resolve(gfx::Image(
      gfx::ImageSkia::CreateFromBitmap(result->bitmap, scale_factor)));
  capture_handle.RunAndReset();
}

std::optional<base::TimeDelta> GetCursorBlinkInterval() {
#if BUILDFLAG(IS_MAC)
  std::optional<base::TimeDelta> system_value(
      ui::TextInsertionCaretBlinkPeriodFromDefaults());
  if (system_value)
    return *system_value;
#elif BUILDFLAG(IS_LINUX)
  if (auto* native_theme = ui::NativeTheme::GetInstanceForNativeUi())
    return native_theme->caret_blink_interval();
#elif BUILDFLAG(IS_WIN)
  const auto system_msec = ::GetCaretBlinkTime();
  if (system_msec != 0) {
    return (system_msec == INFINITE) ? base::TimeDelta()
                                     : base::Milliseconds(system_msec);
  }
#endif
  return std::nullopt;
}

struct UserDataLink : public base::SupportsUserData::Data {
  explicit UserDataLink(WebContents* contents) : web_contents(contents) {}

  cppgc::WeakPersistent<WebContents> web_contents;
};
const void* kElectronApiWebContentsKey = &kElectronApiWebContentsKey;

const char kRootName[] = "<root>";

struct FileSystem {
  std::string type;
  std::string file_system_name;
  std::string root_url;
  std::string file_system_path;
};

std::string RegisterFileSystem(content::WebContents* web_contents,
                               const base::FilePath& path) {
  auto* isolated_context = storage::IsolatedContext::GetInstance();
  std::string root_name(kRootName);
  storage::IsolatedContext::ScopedFSHandle file_system =
      isolated_context->RegisterFileSystemForPath(
          storage::kFileSystemTypeLocal, std::string(), path, &root_name);

  content::ChildProcessSecurityPolicy* policy =
      content::ChildProcessSecurityPolicy::GetInstance();
  content::RenderViewHost* render_view_host = web_contents->GetRenderViewHost();
  int renderer_id = render_view_host->GetProcess()->GetDeprecatedID();
  content::ChildProcessId process_id = render_view_host->GetProcess()->GetID();
  policy->GrantReadFileSystem(renderer_id, file_system.id());
  policy->GrantWriteFileSystem(renderer_id, file_system.id());
  policy->GrantCreateFileForFileSystem(renderer_id, file_system.id());
  policy->GrantDeleteFromFileSystem(renderer_id, file_system.id());

  if (!policy->CanReadFile(process_id, path))
    policy->GrantReadFile(process_id, path);

  return file_system.id();
}

FileSystem CreateFileSystemStruct(content::WebContents* web_contents,
                                  const std::string& file_system_id,
                                  const std::string& file_system_path,
                                  const std::string& type) {
  const GURL origin = web_contents->GetURL().DeprecatedGetOriginAsURL();
  std::string file_system_name =
      storage::GetIsolatedFileSystemName(origin, file_system_id);
  std::string root_url = storage::GetIsolatedFileSystemRootURIString(
      origin, file_system_id, kRootName);
  return FileSystem(type, file_system_name, root_url, file_system_path);
}

base::DictValue CreateFileSystemValue(const FileSystem& file_system) {
  base::DictValue value;
  value.Set("type", file_system.type);
  value.Set("fileSystemName", file_system.file_system_name);
  value.Set("rootURL", file_system.root_url);
  value.Set("fileSystemPath", file_system.file_system_path);
  return value;
}

void WriteToFile(const base::FilePath& path,
                 const std::string& content,
                 bool is_base64) {
  base::ScopedBlockingCall scoped_blocking_call(FROM_HERE,
                                                base::BlockingType::WILL_BLOCK);
  DCHECK(!path.empty());

  if (!is_base64) {
    base::WriteFile(path, content);
    return;
  }

  const std::optional<std::vector<uint8_t>> decoded_content =
      base::Base64Decode(content);
  if (decoded_content) {
    base::WriteFile(path, decoded_content.value());
  } else {
    LOG(ERROR) << "Invalid base64. Not writing " << path;
  }
}

void AppendToFile(const base::FilePath& path, const std::string& content) {
  base::ScopedBlockingCall scoped_blocking_call(FROM_HERE,
                                                base::BlockingType::WILL_BLOCK);
  DCHECK(!path.empty());

  base::AppendToFile(path, content);
}

PrefService* GetPrefService(content::WebContents* web_contents) {
  auto* context = web_contents->GetBrowserContext();
  return static_cast<electron::ElectronBrowserContext*>(context)->prefs();
}

// returns a Dict of filesystem_path -> type
[[nodiscard]] const base::DictValue& GetAddedFileSystems(
    content::WebContents* web_contents) {
  return GetPrefService(web_contents)->GetDict(prefs::kDevToolsFileSystemPaths);
}

bool IsDevToolsFileSystemAdded(content::WebContents* web_contents,
                               const std::string_view file_system_path) {
  return GetAddedFileSystems(web_contents).contains(file_system_path);
}

content::RenderFrameHost* GetRenderFrameHost(
    content::NavigationHandle* navigation_handle) {
  content::FrameTreeNodeId frame_tree_node_id =
      navigation_handle->GetFrameTreeNodeId();
  content::FrameTreeNode* frame_tree_node =
      content::FrameTreeNode::GloballyFindByID(frame_tree_node_id);
  content::RenderFrameHostManager* render_manager =
      frame_tree_node->render_manager();
  content::RenderFrameHost* frame_host = nullptr;
  if (render_manager) {
    frame_host = render_manager->speculative_frame_host();
    if (!frame_host)
      frame_host = render_manager->current_frame_host();
  }

  return frame_host;
}
}  // namespace

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)

WebContents::Type GetTypeFromViewType(extensions::mojom::ViewType view_type) {
  switch (view_type) {
    case extensions::mojom::ViewType::kExtensionBackgroundPage:
      return WebContents::Type::kBackgroundPage;

    case extensions::mojom::ViewType::kAppWindow:
    case extensions::mojom::ViewType::kComponent:
    case extensions::mojom::ViewType::kExtensionPopup:
    case extensions::mojom::ViewType::kBackgroundContents:
    case extensions::mojom::ViewType::kExtensionGuest:
    case extensions::mojom::ViewType::kTabContents:
    case extensions::mojom::ViewType::kOffscreenDocument:
    case extensions::mojom::ViewType::kExtensionSidePanel:
    case extensions::mojom::ViewType::kInvalid:
    case extensions::mojom::ViewType::kDeveloperTools:
      return WebContents::Type::kRemote;
  }
}

#endif

// Native registrations and resources outlive an unreachable API wrapper until
// deferred cleanup runs. Only weak lookups may cross back into the cppgc heap.
// One dispose observer also drains these resources before isolate shutdown.
class WebContents::NativeLifecycle final
    : public MicrotasksRunner::Observer,
      public content::WebContentsObserver,
      public content::WebContentsDelegate,
      public content::RenderWidgetHost::InputEventObserver,
      public InspectableWebContentsDelegate,
      public InspectableWebContentsViewDelegate,
      public BackgroundThrottlingSource,
      public ExclusiveAccessContext {
 public:
  using content::WebContentsObserver::Observe;

  explicit NativeLifecycle(WebContents* contents) : contents_(contents) {}

  void StartObservingShutdown() { MicrotasksRunner::AddObserver(this); }

  ~NativeLifecycle() override { DisposeNative(); }

  void OnBeforeMicrotasksRunnerDispose() override {
    if (auto* contents = contents_.Get())
      contents->Dispose();
    DisposeNative();
  }

  void WebContentsCreatedWithFullParams(
      content::WebContents* source,
      int process_id,
      int frame_id,
      const content::mojom::CreateNewWindowParams& params,
      content::WebContents* new_contents) override {
    if (auto* contents = contents_.Get())
      contents->WebContentsCreatedWithFullParams(source, process_id, frame_id,
                                                 params, new_contents);
  }
  void MaybeOverrideCreateParamsForNewWindow(
      content::WebContents::CreateParams* params) override {
    if (auto* contents = contents_.Get())
      contents->MaybeOverrideCreateParamsForNewWindow(params);
  }
  content::WebContents* AddNewContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> new_contents,
      const GURL& url,
      WindowOpenDisposition disposition,
      const blink::mojom::WindowFeatures& features,
      bool user_gesture,
      bool* was_blocked) override {
    if (auto* contents = contents_.Get())
      return contents->AddNewContents(source, std::move(new_contents), url,
                                      disposition, features, user_gesture,
                                      was_blocked);
    if (was_blocked)
      *was_blocked = true;
    return nullptr;
  }
  content::WebContents* OpenURLFromTab(
      content::WebContents* source,
      const content::OpenURLParams& params,
      base::OnceCallback<void(content::NavigationHandle&)> callback) override {
    if (auto* contents = contents_.Get())
      return contents->OpenURLFromTab(source, params, std::move(callback));
    return nullptr;
  }
  void BeforeUnloadFired(content::WebContents* source,
                         bool proceed,
                         bool* proceed_to_fire_unload) override {
    if (auto* contents = contents_.Get())
      contents->BeforeUnloadFired(source, proceed, proceed_to_fire_unload);
    else
      *proceed_to_fire_unload = true;
  }
  void SetContentsBounds(content::WebContents* source,
                         const gfx::Rect& bounds) override {
    if (auto* contents = contents_.Get())
      contents->SetContentsBounds(source, bounds);
  }
  void CloseContents(content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      contents->CloseContents(source);
  }
  void ActivateContents(content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      contents->ActivateContents(source);
  }
  void UpdateTargetURL(content::WebContents* source, const GURL& url) override {
    if (auto* contents = contents_.Get())
      contents->UpdateTargetURL(source, url);
  }
  bool HandleContextMenu(content::RenderFrameHost& frame,
                         const content::ContextMenuParams& params) override {
    if (auto* contents = contents_.Get())
      return contents->HandleContextMenu(frame, params);
    return false;
  }
  bool HandleKeyboardEvent(
      content::WebContents* source,
      const input::NativeWebKeyboardEvent& event) override {
    if (auto* contents = contents_.Get())
      return contents->HandleKeyboardEvent(source, event);
    return false;
  }
  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(
      content::WebContents* source,
      const input::NativeWebKeyboardEvent& event) override {
    if (auto* contents = contents_.Get())
      return contents->PreHandleKeyboardEvent(source, event);
    return content::KeyboardEventProcessingResult::NOT_HANDLED;
  }
  void ContentsZoomChange(bool zoom_in) override {
    if (auto* contents = contents_.Get())
      contents->ContentsZoomChange(zoom_in);
  }
  void EnterFullscreenModeForTab(
      content::RenderFrameHost* frame,
      const blink::mojom::FullscreenOptions& options) override {
    if (auto* contents = contents_.Get())
      contents->EnterFullscreenModeForTab(frame, options);
  }
  void ExitFullscreenModeForTab(content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      contents->ExitFullscreenModeForTab(source);
  }
  void RendererUnresponsive(content::WebContents* source,
                            content::RenderWidgetHost* host,
                            base::RepeatingClosure restarter) override {
    if (auto* contents = contents_.Get())
      contents->RendererUnresponsive(source, host, std::move(restarter));
  }
  void RendererResponsive(content::WebContents* source,
                          content::RenderWidgetHost* host) override {
    if (auto* contents = contents_.Get())
      contents->RendererResponsive(source, host);
  }
  bool SaveFrame(const GURL& url,
                 const content::Referrer& referrer,
                 content::RenderFrameHost* frame) override {
    if (auto* contents = contents_.Get())
      return contents->SaveFrame(url, referrer, frame);
    return false;
  }
  void RequestPointerLock(content::WebContents* source,
                          bool user_gesture,
                          bool last_unlocked_by_target) override {
    if (auto* contents = contents_.Get())
      contents->RequestPointerLock(source, user_gesture,
                                   last_unlocked_by_target);
    else
      source->GotResponseToPointerLockRequest(
          blink::mojom::PointerLockResult::kPermissionDenied);
  }
  void LostPointerLock() override {
    if (auto* contents = contents_.Get())
      contents->LostPointerLock();
  }
  void RequestKeyboardLock(content::WebContents* source,
                           bool esc_key_locked) override {
    if (auto* contents = contents_.Get())
      contents->RequestKeyboardLock(source, esc_key_locked);
    else
      source->GotResponseToKeyboardLockRequest(false);
  }
  void CancelKeyboardLockRequest(content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      contents->CancelKeyboardLockRequest(source);
  }
  bool CheckMediaAccessPermission(content::RenderFrameHost* frame,
                                  const url::Origin& origin,
                                  blink::mojom::MediaStreamType type) override {
    if (auto* contents = contents_.Get())
      return contents->CheckMediaAccessPermission(frame, origin, type);
    return false;
  }
  void RequestMediaAccessPermission(
      content::WebContents* source,
      const content::MediaStreamRequest& request,
      content::MediaResponseCallback callback) override {
    if (auto* contents = contents_.Get())
      contents->RequestMediaAccessPermission(source, request,
                                             std::move(callback));
    else
      content::WebContentsDelegate::RequestMediaAccessPermission(
          source, request, std::move(callback));
  }
  content::JavaScriptDialogManager* GetJavaScriptDialogManager(
      content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      return contents->GetJavaScriptDialogManager(source);
    return nullptr;
  }
  void UpdatePreferredSize(content::WebContents* source,
                           const gfx::Size& size) override {
    if (auto* contents = contents_.Get())
      contents->UpdatePreferredSize(source, size);
  }
  void DraggableRegionsChanged(
      const std::vector<blink::mojom::DraggableRegionPtr>& regions,
      content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      contents->DraggableRegionsChanged(regions, source);
  }
#if BUILDFLAG(ENABLE_PRINTING)
  void PrintCrossProcessSubframe(
      content::WebContents* source,
      const gfx::Rect& rect,
      int cookie,
      content::RenderFrameHost* frame) const override {
    if (auto* contents = contents_.Get())
      contents->PrintCrossProcessSubframe(source, rect, cookie, frame);
  }
#endif
  bool CanOverscrollContent() override {
    if (auto* contents = contents_.Get())
      return contents->CanOverscrollContent();
    return false;
  }
  std::unique_ptr<content::EyeDropper> OpenEyeDropper(
      content::RenderFrameHost* frame,
      content::EyeDropperListener* listener) override {
    if (auto* contents = contents_.Get())
      return contents->OpenEyeDropper(frame, listener);
    return nullptr;
  }
  void RunFileChooser(content::RenderFrameHost* frame,
                      scoped_refptr<content::FileSelectListener> listener,
                      const blink::mojom::FileChooserParams& params) override {
    if (auto* contents = contents_.Get())
      contents->RunFileChooser(frame, std::move(listener), params);
    else
      listener->FileSelectionCanceled();
  }
  void EnumerateDirectory(content::WebContents* source,
                          scoped_refptr<content::FileSelectListener> listener,
                          const base::FilePath& path) override {
    if (auto* contents = contents_.Get())
      contents->EnumerateDirectory(source, std::move(listener), path);
    else
      listener->FileSelectionCanceled();
  }
  gfx::Size GetSizeForNewRenderView(content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      return contents->GetSizeForNewRenderView(source);
    return {};
  }
  bool IsFullscreenForTabOrPending(
      const content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      return contents->IsFullscreenForTabOrPending(source);
    return false;
  }
  content::FullscreenState GetFullscreenState(
      const content::WebContents* source) const override {
    if (auto* contents = contents_.Get())
      return contents->GetFullscreenState(source);
    return content::WebContentsDelegate::GetFullscreenState(source);
  }
  bool TakeFocus(content::WebContents* source, bool reverse) override {
    if (auto* contents = contents_.Get())
      return contents->TakeFocus(source, reverse);
    return false;
  }
  blink::mojom::DisplayMode GetDisplayMode(
      const content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      return contents->GetDisplayMode(source);
    return content::WebContentsDelegate::GetDisplayMode(source);
  }
  content::PictureInPictureResult EnterPictureInPicture(
      content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      return contents->EnterPictureInPicture(source);
    return content::WebContentsDelegate::EnterPictureInPicture(source);
  }
  void ExitPictureInPicture() override {
    if (auto* contents = contents_.Get())
      contents->ExitPictureInPicture();
  }
  bool ShouldFocusPageAfterCrash(content::WebContents* source) override {
    if (auto* contents = contents_.Get())
      return contents->ShouldFocusPageAfterCrash(source);
    return false;
  }

  void DevToolsReloadPage() override {
    if (auto* contents = contents_.Get())
      contents->DevToolsReloadPage();
  }
  void DevToolsSaveToFile(const std::string& url,
                          const std::string& data,
                          bool save_as,
                          bool is_base64) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsSaveToFile(url, data, save_as, is_base64);
  }
  void DevToolsAppendToFile(const std::string& url,
                            const std::string& data) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsAppendToFile(url, data);
  }
  void DevToolsRequestFileSystems() override {
    if (auto* contents = contents_.Get())
      contents->DevToolsRequestFileSystems();
  }
  void DevToolsAddFileSystem(const std::string& type,
                             const base::FilePath& path) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsAddFileSystem(type, path);
  }
  void DevToolsRemoveFileSystem(const base::FilePath& path) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsRemoveFileSystem(path);
  }
  void DevToolsIndexPath(int request_id,
                         const std::string& path,
                         const std::string& excluded) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsIndexPath(request_id, path, excluded);
  }
  void DevToolsOpenInNewTab(const std::string& url) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsOpenInNewTab(url);
  }
  void DevToolsOpenSearchResultsInNewTab(const std::string& query) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsOpenSearchResultsInNewTab(query);
  }
  void DevToolsStopIndexing(int request_id) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsStopIndexing(request_id);
  }
  void DevToolsSearchInPath(int request_id,
                            const std::string& path,
                            const std::string& query) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsSearchInPath(request_id, path, query);
  }
  void DevToolsSetEyeDropperActive(bool active) override {
    if (auto* contents = contents_.Get())
      contents->DevToolsSetEyeDropperActive(active);
  }
  void DevToolsFocused() override {
    if (auto* contents = contents_.Get())
      contents->DevToolsFocused();
  }
  void DevToolsOpened() override {
    if (auto* contents = contents_.Get())
      contents->DevToolsOpened();
  }
  void DevToolsClosed() override {
    if (auto* contents = contents_.Get())
      contents->DevToolsClosed();
  }
  void DevToolsResized() override {
    if (auto* contents = contents_.Get())
      contents->DevToolsResized();
  }
#if defined(TOOLKIT_VIEWS) && !BUILDFLAG(IS_MAC)
  ui::ImageModel GetDevToolsWindowIcon() override {
    if (auto* contents = contents_.Get())
      return contents->GetDevToolsWindowIcon();
    return {};
  }
#endif
#if BUILDFLAG(IS_LINUX)
  void GetDevToolsWindowWMClass(std::string* name,
                                std::string* class_name) override {
    if (auto* contents = contents_.Get())
      contents->GetDevToolsWindowWMClass(name, class_name);
  }
#endif
  void OnInputEvent(const content::RenderWidgetHost& host,
                    const blink::WebInputEvent& event,
                    input::InputEventSource source) override {
    if (auto* contents = contents_.Get())
      contents->OnInputEvent(host, event, source);
  }
  bool GetBackgroundThrottling() const override {
    if (auto* contents = contents_.Get())
      return contents->GetBackgroundThrottling();
    return true;
  }
  Profile* GetProfile() override { return nullptr; }
  bool IsFullscreen() const override {
    if (auto* contents = contents_.Get())
      return contents->IsFullscreen();
    return false;
  }
  void EnterFullscreen(const url::Origin& origin,
                       ExclusiveAccessBubbleType bubble_type,
                       FullscreenTabParams params) override {}
  void ExitFullscreen() override {}
  void UpdateExclusiveAccessBubble(
      const ExclusiveAccessBubbleParams& params,
      ExclusiveAccessBubbleHideCallback callback) override {}
  bool IsExclusiveAccessBubbleDisplayed() const override { return false; }
  void OnExclusiveAccessUserInput() override {}
  content::WebContents* GetWebContentsForExclusiveAccess() override {
    return contents_ ? web_contents() : nullptr;
  }
  bool CanUserEnterFullscreen() const override { return true; }
  bool CanUserExitFullscreen() const override { return true; }

  void BeforeUnloadFired(bool proceed) override {
    if (auto* contents = contents_.Get())
      contents->BeforeUnloadFired(proceed);
  }
  void OnBackgroundColorChanged() override {
    if (auto* contents = contents_.Get())
      contents->OnBackgroundColorChanged();
  }
  void RenderFrameCreated(content::RenderFrameHost* frame) override {
    if (auto* contents = contents_.Get())
      contents->RenderFrameCreated(frame);
  }
  void RenderFrameDeleted(content::RenderFrameHost* frame) override {
    if (fullscreen_frame_ == frame)
      fullscreen_frame_ = nullptr;
    WebContents::RenderFrameDeleted(frame);
  }
  void RenderFrameHostChanged(content::RenderFrameHost* old_host,
                              content::RenderFrameHost* new_host) override {
    if (new_host->IsInPrimaryMainFrame()) {
      if (old_host)
        old_host->GetRenderWidgetHost()->RemoveInputEventObserver(this);
      new_host->GetRenderWidgetHost()->AddInputEventObserver(this);
    }
    WebContents::RenderFrameHostChanged(old_host, new_host);
  }
  void FrameDeleted(content::FrameTreeNodeId id) override {
    WebContents::FrameDeleted(id);
  }
  void RenderViewDeleted(content::RenderViewHost* host) override {
    if (auto* contents = contents_.Get())
      contents->RenderViewDeleted(host);
  }
  void PrimaryMainFrameRenderProcessGone(
      base::TerminationStatus status) override {
    if (auto* contents = contents_.Get())
      contents->PrimaryMainFrameRenderProcessGone(status);
  }
  void DOMContentLoaded(content::RenderFrameHost* frame) override {
    if (auto* contents = contents_.Get())
      contents->DOMContentLoaded(frame);
  }
  void DidFinishLoad(content::RenderFrameHost* frame,
                     const GURL& url) override {
    if (auto* contents = contents_.Get())
      contents->DidFinishLoad(frame, url);
  }
  void DidFailLoad(content::RenderFrameHost* frame,
                   const GURL& url,
                   int error_code) override {
    if (auto* contents = contents_.Get())
      contents->DidFailLoad(frame, url, error_code);
  }
  void DidStartLoading() override {
    if (auto* contents = contents_.Get())
      contents->DidStartLoading();
  }
  void DidStopLoading() override {
    if (auto* contents = contents_.Get())
      contents->DidStopLoading();
  }
  void DidStartNavigation(content::NavigationHandle* navigation) override {
    if (auto* contents = contents_.Get())
      contents->DidStartNavigation(navigation);
  }
  void DidRedirectNavigation(content::NavigationHandle* navigation) override {
    if (auto* contents = contents_.Get())
      contents->DidRedirectNavigation(navigation);
  }
  void ReadyToCommitNavigation(content::NavigationHandle* navigation) override {
    if (auto* contents = contents_.Get())
      contents->ReadyToCommitNavigation(navigation);
  }
  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (auto* contents = contents_.Get())
      contents->DidFinishNavigation(navigation);
  }
  void DidReceiveFindReply(int request_id,
                           int matches,
                           const gfx::Rect& selection,
                           int active_match,
                           bool final_update) override {
    if (auto* contents = contents_.Get())
      contents->DidReceiveFindReply(request_id, matches, selection,
                                    active_match, final_update);
  }
  void WebContentsDestroyed() override {
    DisposeWebFrames();
    DetachCallbacks();
    if (inspectable_web_contents_ && externally_owned_)
      inspectable_web_contents_->ReleaseWebContents();
    if (auto* contents = contents_.Get()) {
      contents->WebContentsDestroyed();
    } else {
      load_url_promises_.DidStopLoading();
    }
    owner_window_ = nullptr;
    Observe(nullptr);
  }
  void NavigationEntryCommitted(
      const content::LoadCommittedDetails& details) override {
    if (auto* contents = contents_.Get())
      contents->NavigationEntryCommitted(details);
  }
  void TitleWasSet(content::NavigationEntry* entry) override {
    if (auto* contents = contents_.Get())
      contents->TitleWasSet(entry);
  }
  void DidUpdateFaviconURL(content::RenderFrameHost* frame,
                           const std::vector<blink::mojom::FaviconURLPtr>& urls,
                           blink::mojom::FaviconUpdateReason reason) override {
    if (auto* contents = contents_.Get())
      contents->DidUpdateFaviconURL(frame, urls, reason);
  }
  void MediaStartedPlaying(const MediaPlayerInfo& info,
                           const content::MediaPlayerId& id) override {
    if (auto* contents = contents_.Get())
      contents->MediaStartedPlaying(info, id);
  }
  void MediaStoppedPlaying(const MediaPlayerInfo& info,
                           const content::MediaPlayerId& id,
                           MediaStoppedReason reason) override {
    if (auto* contents = contents_.Get())
      contents->MediaStoppedPlaying(info, id, reason);
  }
  void DidChangeThemeColor() override {
    if (auto* contents = contents_.Get())
      contents->DidChangeThemeColor();
  }
  void OnCursorChanged(const ui::Cursor& cursor) override {
    if (auto* contents = contents_.Get())
      contents->OnCursorChanged(cursor);
  }
  void DidAcquireFullscreen(content::RenderFrameHost* frame) override {
    if (auto* contents = contents_.Get())
      contents->DidAcquireFullscreen(frame);
  }
  void OnWebContentsFocused(content::RenderWidgetHost* host) override {
    if (auto* contents = contents_.Get())
      contents->OnWebContentsFocused(host);
  }
  void OnWebContentsLostFocus(content::RenderWidgetHost* host) override {
    if (auto* contents = contents_.Get())
      contents->OnWebContentsLostFocus(host);
  }
  void OnAudioStateChanged(bool audible) override {
    if (auto* contents = contents_.Get())
      contents->OnAudioStateChanged(audible);
  }
  void OnDidAddMessageToConsole(
      content::RenderFrameHost* frame,
      blink::mojom::ConsoleMessageLevel level,
      const std::u16string& message,
      int32_t line,
      const std::u16string& source,
      const std::optional<std::u16string>& stack_trace) override {
    if (auto* contents = contents_.Get())
      contents->OnDidAddMessageToConsole(frame, level, message, line, source,
                                         stack_trace);
  }

 private:
  friend class WebContents;

  void DisposeWebFrames() {
    if (auto* contents = web_contents())
      WebFrameMain::DestroyAllForWebContents(contents);
  }

  base::WeakPtr<NativeLifecycle> GetWeakPtr() {
    return weak_factory_.GetWeakPtr();
  }

  void OnDevToolsIndexingWorkCalculated(int request_id,
                                        const std::string& file_system_path,
                                        int total_work) {
    if (auto* contents = contents_.Get()) {
      contents->OnDevToolsIndexingWorkCalculated(request_id, file_system_path,
                                                 total_work);
    }
  }

  void OnDevToolsIndexingWorked(int request_id,
                                const std::string& file_system_path,
                                int worked) {
    if (auto* contents = contents_.Get())
      contents->OnDevToolsIndexingWorked(request_id, file_system_path, worked);
  }

  void OnDevToolsIndexingDone(int request_id,
                              const std::string& file_system_path) {
    if (auto* contents = contents_.Get())
      contents->OnDevToolsIndexingDone(request_id, file_system_path);
  }

  void OnDevToolsSearchCompleted(int request_id,
                                 const std::string& file_system_path,
                                 const std::vector<std::string>& file_paths) {
    if (auto* contents = contents_.Get()) {
      contents->OnDevToolsSearchCompleted(request_id, file_system_path,
                                          file_paths);
    }
  }

  bool OnMouseEvent(const blink::WebMouseEvent& event) {
    if (auto* contents = contents_.Get())
      return contents->OnMouseEvent(event);
    return false;
  }

  void ReconcileCaretBrowsingCount(bool enabled) {
    if (caret_browsing_counted_ == enabled)
      return;
    caret_browsing_counted_ = enabled;
    AdjustCaretBrowsingCount(enabled ? 1 : -1);
  }

  void DetachCallbacks() {
    // This is idempotent: will-destroy handlers may re-enable caret browsing
    // after explicit teardown first releases the process-wide contribution.
    ReconcileCaretBrowsingCount(false);

    // Queued DevTools IPC must not call either delegate during native teardown.
    if (inspectable_web_contents_) {
      if (auto* view = inspectable_web_contents_->GetView())
        view->SetDelegate(nullptr);
      inspectable_web_contents_->SetDelegate(nullptr);
    }
    if (web_contents()) {
      auto* permission_manager = static_cast<ElectronPermissionManager*>(
          web_contents()
              ->GetBrowserContext()
              ->GetPermissionControllerDelegate());
      if (permission_manager)
        permission_manager->CancelPendingRequests(web_contents());
      if (web_contents()->GetDelegate() == this)
        web_contents()->SetDelegate(nullptr);
      web_contents()->RemoveUserData(kElectronApiWebContentsKey);
      if (auto* host = web_contents()->GetRenderViewHost())
        host->GetWidget()->RemoveInputEventObserver(this);
    }
    background_throttling_registration_.RunAndReset();
    // Stop observing the embedder's zoom controller before destroying the
    // guest.
    if (guest_delegate_)
      guest_delegate_->WillDestroy();
  }

  void DisposeNative() {
    if (disposed_)
      return;
    disposed_ = true;
    weak_factory_.InvalidateWeakPtrs();
    MicrotasksRunner::RemoveObserver(this);
    DetachCallbacks();
    if (!contents_.Get())
      load_url_promises_.DidStopLoading();
    // These helpers observe the inspectable contents or its views.
    draggable_region_debugger_.reset();
    frame_subscriber_.reset();
    devtools_context_menu_.reset();
    eye_dropper_.reset();
    if (web_contents() && (externally_owned_ || !inspectable_web_contents_))
      DisposeWebFrames();
    // Attached guests and extension background pages have an external owner.
    if (inspectable_web_contents_ && externally_owned_) {
      inspectable_web_contents_->ReleaseWebContents();
    }
    inspectable_web_contents_.reset();
    owner_window_ = nullptr;
    Observe(nullptr);
    fullscreen_frame_ = nullptr;
    guest_delegate_.reset();
    exclusive_access_manager_.reset();
#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
    script_executor_.reset();
#endif
    contents_.Clear();
  }

  cppgc::WeakPersistent<WebContents> contents_;
  LoadURLPromises load_url_promises_;
  std::unique_ptr<InspectableWebContents> inspectable_web_contents_;
  std::unique_ptr<WebViewGuestDelegate> guest_delegate_;
  std::unique_ptr<FrameSubscriber> frame_subscriber_;
  std::unique_ptr<ExclusiveAccessManager> exclusive_access_manager_ =
      std::make_unique<ExclusiveAccessManager>(this);
  std::unique_ptr<DevToolsEyeDropper> eye_dropper_;
  std::unique_ptr<DevToolsContextMenu> devtools_context_menu_;
  std::unique_ptr<DraggableRegionDebugger> draggable_region_debugger_;
#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
  std::unique_ptr<extensions::ScriptExecutor> script_executor_;
#endif
  base::WeakPtr<NativeWindow> owner_window_;
  base::ScopedClosureRunner background_throttling_registration_;
  raw_ptr<content::RenderFrameHost> fullscreen_frame_ = nullptr;
  bool caret_browsing_counted_ = false;
  bool externally_owned_ = false;
  bool disposed_ = false;
  content::RenderWidgetHost::MouseEventCallback mouse_event_callback_;
  base::WeakPtrFactory<NativeLifecycle> weak_factory_{this};
};

WebContents::WebContents(v8::Isolate* isolate,
                         content::WebContents* web_contents)
    : type_(Type::kRemote),
      id_(GetAllWebContents().Add(cppgc::WeakPersistent<WebContents>(this)))
#if BUILDFLAG(ENABLE_PRINTING)
      ,
      print_task_runner_(CreatePrinterHandlerTaskRunner())
#endif
{
  native_lifecycle_ = std::make_unique<NativeLifecycle>(this);
  Observe(web_contents);

  // A Type::kRemote WebContents returns from InitWithExtensionView() before the
  // funnel below, so it takes its caret browsing reference here instead.
  ReconcileCaretBrowsingCount(
      web_contents->GetMutableRendererPrefs()->caret_browsing_enabled);

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
  // WebContents created by extension host will have valid ViewType set.
  extensions::mojom::ViewType view_type = extensions::GetViewType(web_contents);
  if (view_type != extensions::mojom::ViewType::kInvalid) {
    InitWithExtensionView(isolate, web_contents, view_type);
  }

  extensions::ElectronExtensionWebContentsObserver::CreateForWebContents(
      web_contents);
  native_lifecycle_->script_executor_ =
      std::make_unique<extensions::ScriptExecutor>(web_contents);
#endif

  if (type_ == Type::kRemote)
    keep_alive_ = this;

  // TODO: This works for main frames, but does not work for child frames.
  // See: https://github.com/electron/electron/issues/49256
  web_contents->SetSupportsDraggableRegions(true);

  session_ = Session::FromOrCreate(isolate, GetBrowserContext());
  native_lifecycle_->StartObservingShutdown();

  SetUserAgent(GetBrowserContext()->GetUserAgent());

  web_contents->SetUserData(kElectronApiWebContentsKey,
                            std::make_unique<UserDataLink>(this));
  InitZoomController(web_contents, gin::Dictionary::CreateEmpty(isolate));
}

WebContents::WebContents(v8::Isolate* isolate,
                         std::unique_ptr<content::WebContents> web_contents,
                         Type type)
    : type_(type),
      id_(GetAllWebContents().Add(cppgc::WeakPersistent<WebContents>(this)))
#if BUILDFLAG(ENABLE_PRINTING)
      ,
      print_task_runner_(CreatePrinterHandlerTaskRunner())
#endif
{
  DCHECK(type != Type::kRemote)
      << "Can't take ownership of a remote WebContents";
  native_lifecycle_ = std::make_unique<NativeLifecycle>(this);
  Observe(web_contents.get());
  session_ = Session::FromOrCreate(isolate, GetBrowserContext());
  native_lifecycle_->StartObservingShutdown();
  InitWithSessionAndOptions(isolate, std::move(web_contents),
                            session_->browser_context(),
                            gin::Dictionary::CreateEmpty(isolate));
}

WebContents::WebContents(v8::Isolate* isolate,
                         const gin_helper::Dictionary& options)
    : id_(GetAllWebContents().Add(cppgc::WeakPersistent<WebContents>(this)))
#if BUILDFLAG(ENABLE_PRINTING)
      ,
      print_task_runner_(CreatePrinterHandlerTaskRunner())
#endif
{
  // Read options.
  native_lifecycle_ = std::make_unique<NativeLifecycle>(this);
  options.Get("backgroundThrottling", &background_throttling_);

  // Get type
  options.Get("type", &type_);

  // Set by BrowserWindow on the contents it creates; see
  // electron_api_browser_window.cc. Consume it here, before
  // 'web-contents-created' hands these contents to any listener: the
  // preferences object belongs to the caller and may be reused for other
  // contents, which must not inherit the mark.
  if (options.GetHidden(options::kOwnedByWindow, &owned_by_window_))
    gin_helper::Dictionary(options).DeleteHidden(options::kOwnedByWindow);

  // Get transparent for guest view
  options.Get("transparent", &guest_transparent_);

  // Offscreen rendering
  v8::Local<v8::Value> use_offscreen;
  if (options.Get(options::kOffscreen, &use_offscreen)) {
    if (use_offscreen->IsBoolean()) {
      bool b = false;
      if (options.Get(options::kOffscreen, &b) && b) {
        type_ = Type::kOffScreen;
      }
    } else if (use_offscreen->IsObject()) {
      type_ = Type::kOffScreen;
      auto use_offscreen_dict =
          gin_helper::Dictionary::CreateEmpty(options.isolate());
      options.Get(options::kOffscreen, &use_offscreen_dict);
      use_offscreen_dict.Get(options::kUseSharedTexture,
                             &offscreen_use_shared_texture_);
      use_offscreen_dict.Get(options::kSharedTexturePixelFormat,
                             &offscreen_shared_texture_pixel_format_);
      use_offscreen_dict.Get(options::kDeviceScaleFactor,
                             &offscreen_device_scale_factor_);
    }
  }

  // Wake lock disabling
  bool disable_wake_locks = false;
  options.Get(options::kDisableWakeLocks, &disable_wake_locks);

  // Init embedder earlier
  WebContents* embedder = nullptr;
  options.Get("embedder", &embedder);
  embedder_ = embedder;

  // Whether to enable DevTools.
  options.Get("devTools", &enable_devtools_);

  const bool initially_shown = options.ValueOrDefault(options::kShow, true);

  // Obtain the session.
  std::string partition;
  api::Session* session = nullptr;
  if (options.Get("session", &session) && session) {
  } else if (options.Get("partition", &partition)) {
    session = Session::FromPartition(isolate, partition);
  } else {
    // Use the default session if not specified.
    session = Session::FromPartition(isolate, "");
  }
  session_ = session;
  ElectronBrowserContext* const browser_context = session->browser_context();
  DCHECK(browser_context != nullptr);

  std::unique_ptr<content::WebContents> web_contents;
  if (is_guest()) {
    scoped_refptr<content::SiteInstance> site_instance =
        content::SiteInstance::CreateForURL(browser_context,
                                            GURL("chrome-guest://fake-host"));
    content::WebContents::CreateParams params{browser_context, site_instance};
    native_lifecycle_->guest_delegate_ =
        std::make_unique<WebViewGuestDelegate>(embedder->web_contents(), this);
    params.guest_delegate = native_lifecycle_->guest_delegate_.get();
    params.enable_wake_locks = !disable_wake_locks;

    if (embedder->IsOffScreen()) {
      auto* view = new OffScreenWebContentsView(
          false, offscreen_use_shared_texture_,
          offscreen_shared_texture_pixel_format_,
          offscreen_device_scale_factor_,
          base::BindRepeating(&WebContents::OnPaint, WeakRef()));
      params.view = view;
      params.delegate_view = view;

      web_contents = content::WebContents::Create(params);
      view->SetWebContents(web_contents.get());
    } else {
      web_contents = content::WebContents::Create(params);
    }
  } else if (IsOffScreen()) {
    // webPreferences does not have a transparent option, so if the window needs
    // to be transparent, that will be set at electron_api_browser_window.cc#L57
    // and we then need to pull it back out and check it here.
    std::string background_color_str;
    options.GetHidden(options::kBackgroundColor, &background_color_str);
    SkColor bc = ParseCSSColor(background_color_str).value_or(SK_ColorWHITE);
    bool transparent = bc == SK_ColorTRANSPARENT;

    content::WebContents::CreateParams params{browser_context};
    auto* view = new OffScreenWebContentsView(
        transparent, offscreen_use_shared_texture_,
        offscreen_shared_texture_pixel_format_, offscreen_device_scale_factor_,
        base::BindRepeating(&WebContents::OnPaint, WeakRef()));
    params.view = view;
    params.delegate_view = view;
    params.enable_wake_locks = !disable_wake_locks;

    web_contents = content::WebContents::Create(params);
    view->SetWebContents(web_contents.get());
  } else {
    content::WebContents::CreateParams params{browser_context};
    params.initially_hidden = !initially_shown;
    params.enable_wake_locks = !disable_wake_locks;
    base::AutoReset<bool> reset(
        ElectronBrowserClient::Get()->spare_renderer_compatible(),
        RendererProcessPreferences::From(options).CanUseSpareRenderer());
    web_contents = content::WebContents::Create(params);
  }

  InitWithSessionAndOptions(isolate, std::move(web_contents), browser_context,
                            options);
  native_lifecycle_->StartObservingShutdown();
}

namespace {
std::optional<WebContentsZoomController::ZoomMode> ParseZoomMode(
    const std::string& mode) {
  if (mode == "default")
    return WebContentsZoomController::ZOOM_MODE_DEFAULT;
  if (mode == "isolated")
    return WebContentsZoomController::ZOOM_MODE_ISOLATED;
  if (mode == "manual")
    return WebContentsZoomController::ZOOM_MODE_MANUAL;
  if (mode == "disabled")
    return WebContentsZoomController::ZOOM_MODE_DISABLED;
  return std::nullopt;
}
}  // namespace

void WebContents::InitZoomController(content::WebContents* web_contents,
                                     const gin_helper::Dictionary& options) {
  WebContentsZoomController* const zoom_controller =
      WebContentsZoomController::GetOrCreateForWebContents(web_contents);

  double zoom_factor = 0;
  if (options.Get(options::kZoomFactor, &zoom_factor))
    zoom_controller->SetDefaultZoomFactor(zoom_factor);

  std::string zoom_mode_str;
  if (options.Get(options::kZoomMode, &zoom_mode_str)) {
    // Set mode and persist flag directly on the controller rather than going
    // through SetZoomMode(), which manipulates HostZoomMap temporary zoom
    // levels and requires a fully initialized RenderFrameHost.
    // The mode will take full effect once the first navigation commits.
    auto mode = ParseZoomMode(zoom_mode_str);
    if (mode) {
      bool persist = *mode == WebContentsZoomController::ZOOM_MODE_ISOLATED ||
                     *mode == WebContentsZoomController::ZOOM_MODE_MANUAL;
      zoom_controller->SetPersistZoomMode(persist);
      zoom_controller->set_zoom_mode(*mode);
      // When persisting zoom mode AND a custom zoom factor is set, initialize
      // the tracked zoom level from the factor. Otherwise the first navigation
      // would apply zoom_level_=0 (default) instead of the factor, because
      // SetZoomFactorOnNavigationIfNeeded is skipped in persist mode.
      if (persist && zoom_factor > 0)
        zoom_controller->set_zoom_level(
            blink::ZoomFactorToZoomLevel(zoom_factor));
    }
  }

  // Nothing to do with ZoomController, but this function gets called in all
  // init cases!
  content::RenderViewHost* host = web_contents->GetRenderViewHost();
  if (host)
    host->GetWidget()->AddInputEventObserver(native_lifecycle_.get());
}

void WebContents::InitWithSessionAndOptions(
    v8::Isolate* isolate,
    std::unique_ptr<content::WebContents> owned_web_contents,
    ElectronBrowserContext* browser_context,
    const gin_helper::Dictionary& options) {
  Observe(owned_web_contents.get());
  InitWithWebContents(std::move(owned_web_contents), browser_context,
                      is_guest());

  native_lifecycle_->inspectable_web_contents_->GetView()->SetDelegate(
      native_lifecycle_.get());

  auto* prefs = web_contents()->GetMutableRendererPrefs();

  // Collect preferred languages from OS and browser process. accept_languages
  // effects HTTP header, navigator.languages, and CJK fallback font selection.
  //
  // Note that an application locale set to the browser process might be
  // different with the one set to the preference list.
  // (e.g. overridden with --lang)
  std::string accept_languages =
      g_browser_process->GetApplicationLocale() + ",";
  for (auto const& language : electron::GetPreferredLanguages()) {
    if (language == g_browser_process->GetApplicationLocale())
      continue;
    accept_languages += language + ",";
  }
  accept_languages.pop_back();
  prefs->accept_languages = accept_languages;

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)
  // Update font settings.
  static const gfx::FontRenderParams params(
      gfx::GetFontRenderParams(gfx::FontRenderParamsQuery(), nullptr));
  prefs->should_antialias_text = params.antialiasing;
  prefs->use_subpixel_positioning = params.subpixel_positioning;
  prefs->hinting = params.hinting;
  prefs->use_autohinter = params.autohinter;
  prefs->use_bitmaps = params.use_bitmaps;
  prefs->subpixel_rendering = params.subpixel_rendering;
#endif

  // Honor the system's cursor blink rate settings
  if (auto interval = GetCursorBlinkInterval())
    prefs->caret_blink_interval = *interval;

  // Save the preferences in C++.
  // If there's already a WebContentsPreferences object, we created it as part
  // of the webContents.setWindowOpenHandler path, so don't overwrite it.
  auto* web_preferences = WebContentsPreferences::GetOrCreateForWebContents(
      web_contents(), options);
  ignore_menu_shortcuts_ = web_preferences->ShouldIgnoreMenuShortcuts();
  // Trigger re-calculation of webkit prefs.
  web_contents()->NotifyPreferencesChanged();

  InitZoomController(web_contents(), options);
#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
  extensions::ElectronExtensionWebContentsObserver::CreateForWebContents(
      web_contents());
  native_lifecycle_->script_executor_ =
      std::make_unique<extensions::ScriptExecutor>(web_contents());
#endif

  AutofillDriverFactory::CreateForWebContents(web_contents());

  SetUserAgent(GetBrowserContext()->GetUserAgent());

  if (is_guest()) {
    NativeWindow* owner_window = nullptr;
    if (auto* embedder = this->embedder()) {
      // New WebContents's owner_window is the embedder's owner_window.
      auto* relay =
          NativeWindowRelay::FromWebContents(embedder->web_contents());
      if (relay)
        owner_window = relay->GetNativeWindow();
    }
    if (owner_window)
      SetOwnerWindow(owner_window);
  }

  web_contents()->SetUserData(kElectronApiWebContentsKey,
                              std::make_unique<UserDataLink>(this));
}

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
void WebContents::InitWithExtensionView(v8::Isolate* isolate,
                                        content::WebContents* web_contents,
                                        extensions::mojom::ViewType view_type) {
  // Must reassign type prior to calling `Init`.
  type_ = GetTypeFromViewType(view_type);
  if (type_ == Type::kRemote)
    return;
  if (type_ == Type::kBackgroundPage) {
    // non-background-page WebContents are retained by other classes. We need
    // a native lifetime root for background-page WebContents.
    // The background page api::WebContents will live until the underlying
    // content::WebContents is destroyed.
    keep_alive_ = this;
    native_lifecycle_->externally_owned_ = true;
  }

  // Allow toggling DevTools for background pages
  Observe(web_contents);
  InitWithWebContents(std::unique_ptr<content::WebContents>(web_contents),
                      GetBrowserContext(), is_guest());
  native_lifecycle_->inspectable_web_contents_->GetView()->SetDelegate(
      native_lifecycle_.get());
}
#endif

void WebContents::InitWithWebContents(
    std::unique_ptr<content::WebContents> web_contents,
    ElectronBrowserContext* browser_context,
    bool is_guest) {
  web_contents->SetDelegate(native_lifecycle_.get());
  // As the delegate we route permission checks through this helper, so every
  // adopted WebContents (including extension background pages) needs one.
  WebContentsPermissionHelper::CreateForWebContents(web_contents.get());
  FileSystemAccessWebContentsHelper::CreateForWebContents(web_contents.get());

  // A <webview> guest is created with a copy of its embedder's renderer
  // preferences, so caret browsing may already be enabled. Every path that
  // adopts a content::WebContents funnels through here.
  ReconcileCaretBrowsingCount(
      web_contents->GetMutableRendererPrefs()->caret_browsing_enabled);

  // TODO: This works for main frames, but does not work for child frames.
  // See: https://github.com/electron/electron/issues/49256
  web_contents->SetSupportsDraggableRegions(true);

#if BUILDFLAG(ENABLE_PRINTING)
  PrintViewManagerElectron::CreateForWebContents(web_contents.get());
  printing::CreateCompositeClientIfNeeded(web_contents.get(), GetUserAgent());
#endif

  // Determine whether the WebContents is offscreen.
  auto* web_preferences = WebContentsPreferences::From(web_contents.get());
  offscreen_ = web_preferences && web_preferences->IsOffscreen();

  // Create InspectableWebContents.
  native_lifecycle_->inspectable_web_contents_ =
      std::make_unique<InspectableWebContents>(
          std::move(web_contents), browser_context->prefs(), is_guest);
  native_lifecycle_->inspectable_web_contents_->SetDelegate(
      native_lifecycle_.get());
}

WebContents::~WebContents() {
  GetAllWebContents().Remove(id_);
  // Do not traverse the GC graph or destroy native contents during sweeping.
  // The helper's weak back link is already cleared, and it stays registered for
  // shutdown until the task runs. Shutdown disposed helpers need no deferral.
  if (!native_lifecycle_->disposed_) {
    content::GetUIThreadTaskRunner({})->DeleteSoon(
        FROM_HERE, std::move(native_lifecycle_));
  }
}

InspectableWebContents* WebContents::inspectable_web_contents() const {
  return native_lifecycle_->inspectable_web_contents_.get();
}

NativeWindow* WebContents::owner_window() const {
  return native_lifecycle_->owner_window_.get();
}

void WebContents::set_fullscreen_frame(content::RenderFrameHost* frame) {
  native_lifecycle_->fullscreen_frame_ = frame;
}

DraggableRegionDebugger* WebContents::draggable_region_debugger() const {
  return native_lifecycle_->draggable_region_debugger_.get();
}

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
extensions::ScriptExecutor* WebContents::script_executor() {
  return native_lifecycle_->script_executor_.get();
}
#endif

content::WebContents* WebContents::web_contents() const {
  return native_lifecycle_ ? native_lifecycle_->web_contents() : nullptr;
}

void WebContents::Observe(content::WebContents* contents) {
  native_lifecycle_->Observe(contents);
}

void WebContents::DetachNativeCallbacks() {
  native_lifecycle_->DetachCallbacks();
}

void WebContents::Dispose() {
  // Explicit destruction and shutdown may run JS, unlike GC cleanup. Release
  // native resources here; cppgc reclaims the API object's memory separately.
  if (disposing_)
    return;
  disposing_ = true;
  weak_factory_.Invalidate();
  DetachNativeCallbacks();
  // Stop observing the inspectable contents' views before destroying them.
  native_lifecycle_->draggable_region_debugger_.reset();
  native_lifecycle_->frame_subscriber_.reset();

  // Internal notification that native WebContents teardown is beginning.
  if (native_lifecycle_->inspectable_web_contents_ && !destroyed_)
    Emit("will-destroy");

  native_lifecycle_->DisposeNative();
  WebContentsDestroyed();
  session_ = nullptr;
  debugger_ = nullptr;
  embedder_ = nullptr;
  devtools_web_contents_.Reset();
  pending_child_web_preferences_.Reset();
}

void WebContents::Destroy() {
  if (disposing_ || destroyed_)
    return;
  // cppgc keeps this API object alive, not the native content::WebContents.
  // Defer native deletion when it may still be on a Chromium callback stack.
  // During shutdown, cleanup must complete without waiting for another task.
  if (Browser::Get()->is_shutting_down()) {
    Dispose();
  } else {
    content::GetUIThreadTaskRunner({})->PostTask(
        FROM_HERE,
        base::BindOnce(&WebContents::Dispose, gin::WrapPersistent(this)));
  }
}

void WebContents::DestroyNow() {
  if (disposing_ || destroyed_)
    return;
  Dispose();
}

void WebContents::Close(std::optional<gin_helper::Dictionary> options) {
  bool dispatch_beforeunload = false;
  if (options)
    options->Get("waitForBeforeUnload", &dispatch_beforeunload);
  if (dispatch_beforeunload &&
      web_contents()->NeedToFireBeforeUnloadOrUnloadEvents()) {
    NotifyUserActivation();
    web_contents()->DispatchBeforeUnload(false /* auto_cancel */);
  } else {
    web_contents()->Close();
  }
}

void WebContents::OnDidAddMessageToConsole(
    content::RenderFrameHost* source_frame,
    blink::mojom::ConsoleMessageLevel level,
    const std::u16string& message,
    int32_t line_no,
    const std::u16string& source_id,
    const std::optional<std::u16string>& untrusted_stack_trace) {
  if (!console_message_observed_)
    return;
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);

  gin_helper::internal::Event* event =
      gin_helper::internal::Event::New(isolate);
  v8::Local<v8::Object> event_object =
      event->GetWrapper(isolate).ToLocalChecked();

  gin_helper::Dictionary dict(isolate, event_object);
  dict.SetGetter("frame", source_frame);
  dict.Set("level", level);
  dict.Set("message", message);
  dict.Set("lineNumber", line_no);
  dict.Set("sourceId", source_id);

  EmitWithoutEvent("console-message", event_object);
}

void WebContents::WebContentsCreatedWithFullParams(
    content::WebContents* source_contents,
    int opener_render_process_id,
    int opener_render_frame_id,
    const content::mojom::CreateNewWindowParams& params,
    content::WebContents* new_contents) {
  AdoptChildWebContents(new_contents, params.target_url, params.frame_name,
                        params.referrer.To<content::Referrer>(),
                        params.raw_features, params.body);
}

void WebContents::AdoptChildWebContents(
    content::WebContents* new_contents,
    const GURL& url,
    const std::string& frame_name,
    const content::Referrer& referrer,
    const std::string& raw_features,
    const scoped_refptr<network::ResourceRequestBody>& body) {
  ChildWebContentsTracker::CreateForWebContents(new_contents);
  auto* tracker = ChildWebContentsTracker::FromWebContents(new_contents);
  tracker->url = url;
  tracker->frame_name = frame_name;
  tracker->referrer = referrer;
  tracker->raw_features = raw_features;
  tracker->body = body;

  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);

  gin_helper::Dictionary dict;
  gin::ConvertFromV8(isolate, pending_child_web_preferences_.Get(isolate),
                     &dict);
  pending_child_web_preferences_.Reset();

  // Associate the preferences passed in via `setWindowOpenHandler` with the
  // content::WebContents that was just created for the child window. These
  // preferences will be picked up by the RenderWidgetHost via its call to the
  // delegate's OverrideWebkitPrefs.
  WebContentsPreferences::CreateForWebContents(new_contents, dict);
}

bool WebContents::OnWillCreateWindow(
    content::RenderFrameHost* opener,
    const GURL& target_url,
    const std::string& frame_name,
    const std::string& raw_features,
    WindowOpenDisposition disposition,
    const content::Referrer& referrer,
    const scoped_refptr<network::ResourceRequestBody>& body,
    bool opener_suppressed,
    bool* no_javascript_access) {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);

  pending_child_web_preferences_.Reset();

  content::WeakDocumentPtr pip_opener_document;
  if (disposition == WindowOpenDisposition::kNewPictureInPicture)
    pip_opener_document = opener->GetWeakDocumentPtr();

  // If the app prevents the default the window open is denied and
  // window.open() will return null in the renderer.
  if (Emit("-will-add-new-contents", target_url, frame_name, raw_features,
           disposition, referrer, body)) {
    pending_child_web_preferences_.Reset();
    return false;
  }

  if (disposition == WindowOpenDisposition::kNewPictureInPicture) {
    auto* requesting_frame = pip_opener_document.AsRenderFrameHostIfValid();
    // The policy callback may run a nested loop and replace the document.
    if (!requesting_frame || !requesting_frame->IsActive()) {
      pending_child_web_preferences_.Reset();
      return false;
    }
  }

  // A suppressed opener (e.g. noopener) already puts the child in its own
  // BrowsingInstance and process, so its sandbox state is honoured either way.
  if (opener_suppressed)
    return true;

  // The OS sandbox is fixed when a renderer process launches, so a child whose
  // sandbox state differs from the opener's process must not share it.
  std::optional<bool> opener_sandboxed =
      ElectronBrowserClient::Get()->IsRendererProcessSandboxed(
          opener->GetProcess()->GetID());
  if (!opener_sandboxed) {
    opener_sandboxed = WebContentsPreferences::ShouldUseSandbox(
        content::WebContents::FromRenderFrameHost(opener));
  }

  gin_helper::Dictionary child_web_preferences =
      gin::Dictionary::CreateEmpty(isolate);
  if (!pending_child_web_preferences_.IsEmpty()) {
    gin::ConvertFromV8(isolate, pending_child_web_preferences_.Get(isolate),
                       &child_web_preferences);
  }

  if (WebContentsPreferences::IsSandboxed(child_web_preferences) !=
      *opener_sandboxed) {
    opener->AddMessageToConsole(
        blink::mojom::ConsoleMessageLevel::kWarning,
        "window.open(): the new window's sandbox setting differs from the "
        "sandbox state of the opener's renderer process, so it was created in "
        "a separate process without an opener relationship and window.open() "
        "returned null. Set `sandbox` (or `nodeIntegration`) explicitly in "
        "webContents.setWindowOpenHandler() to match the opener if the "
        "windows need to share a process.");
    *no_javascript_access = true;
  }
  return true;
}

void WebContents::SetNextChildWebPreferences(
    const gin_helper::Dictionary preferences) {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  // Store these prefs for when Chrome calls WebContentsCreatedWithFullParams
  // with the new child contents.
  pending_child_web_preferences_.Reset(isolate, preferences.GetHandle());
}

void WebContents::MaybeOverrideCreateParamsForNewWindow(
    content::WebContents::CreateParams* create_params) {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  gin_helper::Dictionary dict;
  gin::ConvertFromV8(isolate, pending_child_web_preferences_.Get(isolate),
                     &dict);

  v8::Local<v8::Value> use_offscreen;
  if (dict.Get(options::kOffscreen, &use_offscreen)) {
    bool is_offscreen =
        use_offscreen->IsObject() ||
        (use_offscreen->IsBoolean() &&
         dict.Get(options::kOffscreen, &is_offscreen) && is_offscreen);

    if (is_offscreen) {
      // Use a no-op callback here. The real OnPaint callback will be bound
      // to the child WebContents in AddNewContents via SetCallback().
      auto* view = new OffScreenWebContentsView(
          false, offscreen_use_shared_texture_,
          offscreen_shared_texture_pixel_format_,
          offscreen_device_scale_factor_, base::DoNothing());
      create_params->view = view;
      create_params->delegate_view = view;
    }
  }

  bool disable_wake_locks = false;
  dict.Get(options::kDisableWakeLocks, &disable_wake_locks);
  create_params->enable_wake_locks = !disable_wake_locks;
}

content::WebContents* WebContents::AddNewContents(
    content::WebContents* source,
    std::unique_ptr<content::WebContents> new_contents,
    const GURL& target_url,
    WindowOpenDisposition disposition,
    const blink::mojom::WindowFeatures& window_features,
    bool user_gesture,
    bool* was_blocked) {
  auto* tracker = ChildWebContentsTracker::FromWebContents(new_contents.get());
  DCHECK(tracker);

  const bool document_pip =
      disposition == WindowOpenDisposition::kNewPictureInPicture;
  const auto& pip_options = new_contents->GetPictureInPictureOptions();
  // PiP identity belongs to Chromium's original child, not window features or
  // application-supplied constructor options.
  if (document_pip != pip_options.has_value() ||
      (document_pip &&
       (!source || source != web_contents() ||
        source->GetPictureInPictureOptions().has_value() ||
        new_contents->GetBrowserContext() != source->GetBrowserContext() ||
        new_contents->GetOpener() != source->GetPrimaryMainFrame()))) {
    if (was_blocked)
      *was_blocked = true;
    return nullptr;
  }

  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();

  Type type = Type::kBrowserWindow;
  auto* web_preferences = WebContentsPreferences::From(new_contents.get());
  if (web_preferences && web_preferences->IsOffscreen()) {
    if (document_pip) {
      if (was_blocked)
        *was_blocked = true;
      return nullptr;
    }
    type = Type::kOffScreen;
  }

  v8::HandleScope handle_scope(isolate);
  // Preserve the requested content size through the existing hosting callback.
  const double width = document_pip ? static_cast<double>(pip_options->width)
                                    : window_features.bounds.width();
  const double height = document_pip ? static_cast<double>(pip_options->height)
                                     : window_features.bounds.height();
  base::WeakPtr<content::WebContents> weak_source;
  std::optional<blink::DocumentToken> opener_document;
  if (document_pip) {
    weak_source = source->GetWeakPtr();
    opener_document = source->GetPrimaryMainFrame()->GetDocumentToken();
  }
  const auto same_opener_document = [&] {
    if (!weak_source)
      return false;
    auto* frame = weak_source->GetPrimaryMainFrame();
    return frame->IsRenderFrameLive() &&
           frame->GetDocumentToken() == *opener_document;
  };
  // The '-add-new-contents' handlers below give the child its BrowserWindow,
  // but 'web-contents-created' fires first, so tell it an owner is coming.
  auto* api_web_contents = CreateAndTake(isolate, std::move(new_contents), type,
                                         /*expects_owner_window=*/true);
  auto weak_child = api_web_contents->WeakRef();
  // Creation notifies the application, which may destroy either participant.
  if (document_pip &&
      (!same_opener_document() || api_web_contents->IsDestroyed())) {
    if (was_blocked)
      *was_blocked = true;
    if (!api_web_contents->IsDestroyed())
      api_web_contents->Destroy();
    return nullptr;
  }

  // Rebind the paint callback to the child WebContents. The
  // OffScreenWebContentsView was initially created with the parent's OnPaint
  // in MaybeOverrideCreateParamsForNewWindow, but the paint data
  // belongs to the child.
  if (auto* osr_view = api_web_contents->GetOffScreenWebContentsView()) {
    osr_view->SetCallback(base::BindRepeating(&WebContents::OnPaint,
                                              api_web_contents->WeakRef()));
  }

  // We call RenderFrameCreated here as at this point the empty "about:blank"
  // render frame has already been created.  If the window never navigates again
  // RenderFrameCreated won't be called and certain prefs like
  // "kBackgroundColor" will not be applied.
  auto* frame = api_web_contents->MainFrame();
  if (frame) {
    api_web_contents->HandleNewRenderFrame(frame);
  }

  v8::Local<v8::Object> wrapper;
  if (!api_web_contents->GetWrapper(isolate).ToLocal(&wrapper)) {
    if (was_blocked)
      *was_blocked = true;
    api_web_contents->Destroy();
    return nullptr;
  }
  if (document_pip) {
    if (!same_opener_document() || api_web_contents->IsDestroyed()) {
      if (was_blocked)
        *was_blocked = true;
      if (!api_web_contents->IsDestroyed())
        api_web_contents->Destroy();
      return nullptr;
    }
    auto* manager = PictureInPictureWindowManager::GetInstance();
    // Register before the hosting callback can show the child, so its native
    // document observers and capture coordinator precede presentation.
    manager->EnterDocumentPictureInPicture(source,
                                           api_web_contents->web_contents());
    auto* child = weak_child->Get();
    if (!same_opener_document() || !child || child->IsDestroyed() ||
        manager->GetWebContents() != source ||
        manager->GetChildWebContents() != child->web_contents()) {
      if (was_blocked)
        *was_blocked = true;
      if (child && !child->IsDestroyed())
        child->Destroy();
      return nullptr;
    }
  }
  if (Emit("-add-new-contents", wrapper, disposition, user_gesture,
           window_features.bounds.x(), window_features.bounds.y(), width,
           height, tracker->url, tracker->frame_name, tracker->referrer,
           tracker->raw_features, tracker->body)) {
    if (was_blocked)
      *was_blocked = true;
    if (auto* child = weak_child->Get(); child && !child->IsDestroyed())
      child->Destroy();
  } else if (auto* child = weak_child->Get(); child && !child->IsDestroyed()) {
    // The span in which an owner was promised ends here. If the handlers gave
    // the child a window, a deferred openDevTools() has already run. If not —
    // say a createWindow handler kept the contents out of any widget — don't
    // leave that request, or later ones, waiting for an owner that may never
    // come: the child now decides like any other unowned contents.
    child->owned_by_window_ = false;
    child->FlushPendingDevToolsOpen();
  }

  return nullptr;
}

content::WebContents* WebContents::OpenURLFromTab(
    content::WebContents* source,
    const content::OpenURLParams& params,
    base::OnceCallback<void(content::NavigationHandle&)>
        navigation_handle_callback) {
  auto weak_this = WeakRef();
  if (params.disposition != WindowOpenDisposition::kCurrentTab) {
    // A link opened into a new window (modifier-click, middle-click,
    // target=_blank form post routed here, ...) is a popup like window.open()
    // and is subject to the same embedder policy; see
    // ElectronBrowserClient::CanCreateWindow.
    auto* source_preferences = WebContentsPreferences::From(source);
    if (!source_preferences || source_preferences->ShouldDisablePopups())
      return nullptr;

    using SandboxFlags = network::mojom::WebSandboxFlags;
    SandboxFlags inherited_sandbox_flags = SandboxFlags::kNone;
    // For non-CURRENT_TAB dispositions params.frame_tree_node_id refers to
    // the frame to navigate (which doesn't exist yet), so resolve the
    // initiating frame through the source RenderFrameHost instead.
    auto* initiator = static_cast<content::RenderFrameHostImpl*>(
        content::RenderFrameHost::FromID(params.source_render_process_id,
                                         params.source_render_frame_id));
    if (initiator) {
      // Use the initiating document's active sandboxing flag set (its policy
      // container flags), which is what
      // content::WebContentsImpl::CreateWithOpener consults when deciding
      // whether renderer-created popups must stay sandboxed.
      const SandboxFlags flags = initiator->active_sandbox_flags();
      auto allow = [flags](SandboxFlags flag) {
        return (flags & flag) == SandboxFlags::kNone;
      };
      if (!allow(SandboxFlags::kPopups)) {
        initiator->AddMessageToConsole(
            blink::mojom::ConsoleMessageLevel::kError,
            "Blocked opening a new window because the opener is sandboxed "
            "and the 'allow-popups' keyword is not set.");
        return nullptr;
      }
      // A sandboxed frame may create popups, but unless the
      // 'allow-popups-to-escape-sandbox' keyword is set the new top-level
      // browsing context must inherit the initiator's sandbox flags. See
      // https://html.spec.whatwg.org/C/#attr-iframe-sandbox.
      if (!allow(SandboxFlags::kPropagatesToAuxiliaryBrowsingContexts)) {
        inherited_sandbox_flags = flags;
      }
    }
    OpenURLInNewWebContents(source, params, inherited_sandbox_flags);
    return nullptr;
  }

  if (!weak_this->Get() || !web_contents())
    return nullptr;

  content::NavigationController::LoadURLParams load_url_params(params.url);
  load_url_params.referrer = params.referrer;
  load_url_params.transition_type = params.transition;
  load_url_params.extra_headers = params.extra_headers;
  load_url_params.should_replace_current_entry =
      params.should_replace_current_entry;
  load_url_params.is_renderer_initiated = params.is_renderer_initiated;
  load_url_params.started_from_context_menu = params.started_from_context_menu;
  load_url_params.initiator_origin = params.initiator_origin;
  load_url_params.source_site_instance = params.source_site_instance;
  load_url_params.frame_tree_node_id = params.frame_tree_node_id;
  load_url_params.redirect_chain = params.redirect_chain;
  load_url_params.has_user_gesture = params.user_gesture;
  load_url_params.blob_url_loader_factory = params.blob_url_loader_factory;
  load_url_params.href_translate = params.href_translate;
  load_url_params.reload_type = params.reload_type;

  if (params.post_data) {
    load_url_params.load_type =
        content::NavigationController::LOAD_TYPE_HTTP_POST;
    load_url_params.post_data = params.post_data;
  }

  source->GetController().LoadURLWithParams(load_url_params);
  return source;
}

void WebContents::OpenURLInNewWebContents(
    content::WebContents* source,
    const content::OpenURLParams& params,
    network::mojom::WebSandboxFlags sandbox_flags) {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  auto weak_this = WeakRef();

  // Build the window the way a renderer-created popup is built
  // (OnWillCreateWindow -> WebContentsCreatedWithFullParams ->
  // AddNewContents): the app's window-open handler decides first and leaves
  // the child's webPreferences behind, the child is created in the opener's
  // browser context with those preferences, and only then is it handed to JS.
  pending_child_web_preferences_.Reset();
  if (Emit("-will-add-new-contents", params.url, "", "", params.disposition,
           params.referrer, params.post_data) ||
      !weak_this->Get()) {
    if (weak_this->Get())
      pending_child_web_preferences_.Reset();
    return;
  }

  content::WebContents::CreateParams create_params(source->GetBrowserContext());
  create_params.starting_sandbox_flags = sandbox_flags;
  MaybeOverrideCreateParamsForNewWindow(&create_params);
  std::unique_ptr<content::WebContents> new_contents =
      content::WebContents::Create(create_params);
  AdoptChildWebContents(new_contents.get(), params.url, "", params.referrer, "",
                        params.post_data);

  bool was_blocked = false;
  base::WeakPtr<content::WebContents> target = new_contents->GetWeakPtr();
  AddNewContents(source, std::move(new_contents), params.url,
                 params.disposition, *blink::mojom::WindowFeatures::New(),
                 params.user_gesture, &was_blocked);
  if (was_blocked || !target)
    return;

  // The first navigation keeps the initiator's identity (origin, frame, site
  // instance, user gesture) instead of being re-issued as a browser-initiated
  // load, so Sec-Fetch-Site / SameSite, external protocol attribution and
  // navigation events describe who asked for it.
  content::NavigationController::LoadURLParams load_params(params);
  load_params.frame_tree_node_id = {};
  load_params.override_user_agent =
      content::NavigationController::UA_OVERRIDE_INHERIT;
  target->GetController().LoadURLWithParams(load_params);
}

void WebContents::BeforeUnloadFired(content::WebContents* tab,
                                    bool proceed,
                                    bool* proceed_to_fire_unload) {
  // Note that Chromium does not emit this for navigations.

  // Only the types a user may be looking at get to veto the unload; every
  // other type unloads regardless of |proceed|. The event is internal (specs
  // watch it); preventing it vetoes too.
  const bool interactive = type_ == Type::kBrowserWindow ||
                           type_ == Type::kOffScreen ||
                           type_ == Type::kBrowserView;
  const bool prevented = Emit("-before-unload-fired", proceed);
  *proceed_to_fire_unload = !prevented && (proceed || !interactive);
}

void WebContents::SetContentsBounds(content::WebContents* source,
                                    const gfx::Rect& rect) {
  if (!Emit("content-bounds-updated", rect))
    observers_.Notify(&ExtendedWebContentsObserver::OnSetContentBounds, rect);
}

void WebContents::CloseContents(content::WebContents* source) {
  if (source && source->GetPictureInPictureOptions().has_value()) {
    if (document_pip_close_pending_)
      return;
    document_pip_close_pending_ = true;
    // Chromium's document controller continues using itself after ClosePage().
    // Let it finish before an application close listener can destroy its opener
    // or request a replacement. Ordinary window close notifications stay
    // inline.
    content::GetUIThreadTaskRunner({})->PostTask(
        FROM_HERE, base::BindOnce(
                       [](WebContents* contents) {
                         if (contents && !contents->IsDestroyed())
                           contents->CloseContents(nullptr);
                       },
                       WeakRef()));
    return;
  }
  {
    Emit("close");
    if (document_pip_close_pending_ && (disposing_ || destroyed_))
      return;

    auto* autofill_driver_factory =
        AutofillDriverFactory::FromWebContents(web_contents());
    if (autofill_driver_factory) {
      autofill_driver_factory->CloseAllPopups();
    }
  }

  Destroy();
}

void WebContents::ActivateContents(content::WebContents* source) {
  observers_.Notify(&ExtendedWebContentsObserver::OnActivateContents);
}

void WebContents::UpdateTargetURL(content::WebContents* source,
                                  const GURL& url) {
  Emit("update-target-url", url);
}

bool WebContents::HandleKeyboardEvent(
    content::WebContents* source,
    const input::NativeWebKeyboardEvent& event) {
  if (WebContents* embedder = this->embedder();
      type_ == Type::kWebView && embedder) {
    // Send the unhandled keyboard events back to the embedder.
    return embedder->HandleKeyboardEvent(source, event);
  }

  // Let DevTools consume shortcuts it has registered for (e.g. F8 to pause)
  // even though the inspected page has focus.
  if (native_lifecycle_->inspectable_web_contents_ &&
      native_lifecycle_->inspectable_web_contents_->ForwardKeyboardEvent(
          event)) {
    return true;
  }

  return PlatformHandleKeyboardEvent(source, event);
}

#if !BUILDFLAG(IS_MAC)
// NOTE: The macOS version of this function is found in
// electron_api_web_contents_mac.mm, as it requires calling into objective-C
// code.
bool WebContents::PlatformHandleKeyboardEvent(
    content::WebContents* source,
    const input::NativeWebKeyboardEvent& event) {
  if (ShouldIgnoreMenuShortcutsFor(source))
    return false;

  // Let the NativeWindow handle other parts.
  if (owner_window()) {
    owner_window()->HandleKeyboardEvent(source, event);
    return true;
  }

  return false;
}
#endif

content::KeyboardEventProcessingResult WebContents::PreHandleKeyboardEvent(
    content::WebContents* source,
    const input::NativeWebKeyboardEvent& event) {
  if (native_lifecycle_->exclusive_access_manager_->HandleUserKeyEvent(event))
    return content::KeyboardEventProcessingResult::HANDLED;

  if (event.GetType() == blink::WebInputEvent::Type::kRawKeyDown ||
      event.GetType() == blink::WebInputEvent::Type::kKeyUp) {
    // For backwards compatibility, pretend that `kRawKeyDown` events are
    // actually `kKeyDown`.
    input::NativeWebKeyboardEvent tweaked_event(event);
    if (event.GetType() == blink::WebInputEvent::Type::kRawKeyDown)
      tweaked_event.SetType(blink::WebInputEvent::Type::kKeyDown);
    bool prevent_default = Emit("before-input-event", tweaked_event);
    if (prevent_default) {
      return content::KeyboardEventProcessingResult::HANDLED;
    }
  }

  return content::KeyboardEventProcessingResult::NOT_HANDLED;
}

void WebContents::ContentsZoomChange(bool zoom_in) {
  Emit("zoom-changed", std::string_view{zoom_in ? "in" : "out"});
}

Profile* WebContents::GetProfile() {
  return nullptr;
}

bool WebContents::IsFullscreen() const {
  if (!owner_window())
    return false;

  return owner_window()->IsFullscreen() || is_html_fullscreen();
}

void WebContents::EnterFullscreen(const url::Origin& origin,
                                  ExclusiveAccessBubbleType bubble_type,
                                  FullscreenTabParams fullscreen_tab_params) {}

content::WebContents* WebContents::GetWebContentsForExclusiveAccess() {
  return web_contents();
}

bool WebContents::CanUserEnterFullscreen() const {
  return true;
}

bool WebContents::CanUserExitFullscreen() const {
  return true;
}

bool WebContents::IsExclusiveAccessBubbleDisplayed() const {
  return false;
}

void WebContents::EnterFullscreenModeForTab(
    content::RenderFrameHost* requesting_frame,
    const blink::mojom::FullscreenOptions& options) {
  auto* source = content::WebContents::FromRenderFrameHost(requesting_frame);
  auto* permission_helper =
      WebContentsPermissionHelper::FromWebContents(source);
  auto callback =
      base::BindOnce(&WebContents::OnEnterFullscreenModeForTab, WeakRef(),
                     requesting_frame->GetGlobalFrameToken(), options);
  permission_helper->RequestFullscreenPermission(requesting_frame,
                                                 std::move(callback));
}

void WebContents::OnEnterFullscreenModeForTab(
    const content::GlobalRenderFrameHostToken& frame_token,
    const blink::mojom::FullscreenOptions& options,
    bool allowed) {
  if (!allowed || !owner_window())
    return;

  auto* requesting_frame =
      content::RenderFrameHost::FromFrameToken(frame_token);
  if (!requesting_frame)
    return;

  auto* source = content::WebContents::FromRenderFrameHost(requesting_frame);
  if (IsFullscreenForTabOrPending(source)) {
    DCHECK_EQ(native_lifecycle_->fullscreen_frame_, source->GetFocusedFrame());
    return;
  }

  owner_window()->set_fullscreen_transition_type(
      NativeWindow::FullScreenTransitionType::kHTML);
  native_lifecycle_->exclusive_access_manager_->fullscreen_controller()
      ->EnterFullscreenModeForTab(requesting_frame,
                                  FullscreenTabParams{options.display_id});

  SetHtmlApiFullscreen(true);

  if (native_fullscreen_) {
    // Explicitly trigger a view resize, as the size is not actually changing if
    // the browser is fullscreened, too.
    source->GetRenderViewHost()->GetWidget()->SynchronizeVisualProperties();
  }
}

void WebContents::ExitFullscreenModeForTab(content::WebContents* source) {
  if (!owner_window())
    return;

  // This needs to be called before we exit fullscreen on the native window,
  // or the controller will incorrectly think we weren't fullscreen and bail.
  native_lifecycle_->exclusive_access_manager_->fullscreen_controller()
      ->ExitFullscreenModeForTab(source);

  SetHtmlApiFullscreen(false);

  if (native_fullscreen_) {
    // Explicitly trigger a view resize, as the size is not actually changing if
    // the browser is fullscreened, too. Chrome does this indirectly from
    // `chrome/browser/ui/exclusive_access/fullscreen_controller.cc`.
    source->GetRenderViewHost()->GetWidget()->SynchronizeVisualProperties();
  }
}

void WebContents::RendererUnresponsive(
    content::WebContents* source,
    content::RenderWidgetHost* render_widget_host,
    base::RepeatingClosure hang_monitor_restarter) {
  // The hang monitor's timer keeps counting through system sleep on Windows,
  // so a timeout that lands while suspended or right after waking says nothing
  // about the renderer; give it a full delay from the wake instead.
  const base::TimeTicks last_resume =
      base::PowerMonitor::GetInstance()->GetLastSystemResumeTime();
  if (last_resume.is_max() ||
      (!last_resume.is_null() &&
       base::TimeTicks::Now() - last_resume < input::kHungRendererDelay)) {
    hang_monitor_restarter.Run();
    return;
  }

  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  gin_helper::internal::Event* event =
      gin_helper::internal::Event::New(isolate);
  v8::Local<v8::Object> event_object =
      event->GetWrapper(isolate).ToLocalChecked();
  gin::Dictionary dict(isolate, event_object);

  auto* web_contents_impl = static_cast<content::WebContentsImpl*>(source);
  bool should_ignore = web_contents_impl->ShouldIgnoreUnresponsiveRenderer();
  dict.Set("shouldIgnore", should_ignore);

  bool visible = source->GetVisibility() == content::Visibility::VISIBLE;
  dict.Set("visible", visible);

  auto* rwh_impl =
      static_cast<content::RenderWidgetHostImpl*>(render_widget_host);
  const bool renderer_initialized = rwh_impl->renderer_initialized();
  dict.Set("rendererInitialized", renderer_initialized);

  if (!should_ignore && visible && renderer_initialized)
    EmitWithoutEvent("unresponsive", event_object);
}

bool WebContents::SaveFrame(const GURL& url,
                            const content::Referrer& referrer,
                            content::RenderFrameHost* rfh) {
  // Downloads read file: URLs from disk directly; save asar entries from an
  // extracted copy.
  GURL extracted_url;
  std::u16string file_name;
  if (!asar::GetExtractedFileURL(url, &extracted_url, &file_name))
    return false;
  web_contents()->SaveFrameWithHeaders(extracted_url, referrer, std::string(),
                                       file_name, rfh,
                                       /*is_subresource=*/false);
  return true;
}

void WebContents::RendererResponsive(
    content::WebContents* source,
    content::RenderWidgetHost* render_widget_host) {
  Emit("responsive");
}

bool WebContents::HandleContextMenu(content::RenderFrameHost& render_frame_host,
                                    const content::ContextMenuParams& params) {
  // A WebContents hosting a DevTools frontend directly (e.g. one passed to
  // webContents.setDevToolsWebContents()) keeps its own delegate, so menu
  // requests from InspectorFrontendHost.showContextMenuAtPoint() arrive here
  // instead of at InspectableWebContents. Such requests are recognizable by
  // carrying menu items in |params.custom_items| or by the kNone source type
  // (the request is programmatic, not a user gesture). Show them as a native
  // menu anchored to whichever widget hosts this WebContents; emitting
  // 'context-menu' would drop the items and leave the frontend waiting for a
  // selection forever. Ordinary right-clicks in the frontend still emit
  // 'context-menu' below.
  if (render_frame_host.GetMainFrame()->GetLastCommittedURL().SchemeIs(
          content::kChromeDevToolsScheme) &&
      (!params.custom_items.empty() ||
       params.source_type == ui::mojom::MenuSourceType::kNone)) {
    native_lifecycle_->devtools_context_menu_ =
        std::make_unique<DevToolsContextMenu>(web_contents(), params);
    native_lifecycle_->devtools_context_menu_->RunMenuAt(
        views::Widget::GetTopLevelWidgetForNativeView(
            web_contents()->GetNativeView()));
    return true;
  }

  ui::Clipboard::GetForCurrentThread()->ReadAvailableTypes(
      ui::ClipboardBuffer::kCopyPaste, std::nullopt,
      base::BindOnce(&WebContents::OnReadAvailableTypes, WeakRef(), params,
                     render_frame_host.GetGlobalId()));

  return true;
}

void WebContents::OnReadAvailableTypes(
    const content::ContextMenuParams& params,
    content::GlobalRenderFrameHostId render_frame_host_id,
    std::vector<std::u16string> types) {
  content::RenderFrameHost* render_frame_host =
      content::RenderFrameHost::FromID(render_frame_host_id);
  if (!render_frame_host) {
    return;
  }

  ContextMenuParamsWithRenderFrameHost event_data{
      params,
      render_frame_host,
      !types.empty(),
  };
  auto weak_this = WeakRef();
  Emit("context-menu", event_data);

  if (!weak_this->Get() || !web_contents())
    return;

  // Apps show their own menu, or none, in response to the event above, so
  // nothing reports the renderer's context menu closed the way Chrome's
  // RenderViewContextMenu does. Until it is, Blink's ContextMenuController
  // keeps the right-clicked node and its ancestors alive, even after the page
  // removes them.
  web_contents()->NotifyContextMenuClosed(GURL());
}

void WebContents::DidReceiveFindReply(int request_id,
                                      int number_of_matches,
                                      const gfx::Rect& selection_rect,
                                      int active_match_ordinal,
                                      bool final_update) {
  if (!final_update)
    return;

  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  auto result = gin_helper::Dictionary::CreateEmpty(isolate);
  result.Set("requestId", request_id);
  result.Set("matches", number_of_matches);
  result.Set("selectionArea", selection_rect);
  result.Set("activeMatchOrdinal", active_match_ordinal);
  result.Set("finalUpdate", final_update);  // Deprecate after 2.0
  Emit("found-in-page", result.GetHandle());
}

void WebContents::OnRequestPointerLock(content::WebContents* web_contents,
                                       bool user_gesture,
                                       bool last_unlocked_by_target,
                                       bool allowed) {
  if (allowed) {
    native_lifecycle_->exclusive_access_manager_->pointer_lock_controller()
        ->RequestToLockPointer(web_contents, user_gesture,
                               last_unlocked_by_target);
  } else {
    web_contents->GotResponseToPointerLockRequest(
        blink::mojom::PointerLockResult::kPermissionDenied);
  }
}

void WebContents::RequestPointerLock(content::WebContents* web_contents,
                                     bool user_gesture,
                                     bool last_unlocked_by_target) {
  auto* permission_helper =
      WebContentsPermissionHelper::FromWebContents(web_contents);
  permission_helper->RequestPointerLockPermission(
      user_gesture, last_unlocked_by_target,
      base::BindOnce(&WebContents::OnRequestPointerLock, WeakRef()));
}

void WebContents::LostPointerLock() {
  native_lifecycle_->exclusive_access_manager_->pointer_lock_controller()
      ->ExitExclusiveAccessToPreviousState();
}

void WebContents::OnRequestKeyboardLock(content::WebContents* web_contents,
                                        bool esc_key_locked,
                                        bool allowed) {
  if (allowed) {
    native_lifecycle_->exclusive_access_manager_->keyboard_lock_controller()
        ->RequestKeyboardLock(web_contents, esc_key_locked);
  } else {
    web_contents->GotResponseToKeyboardLockRequest(false);
  }
}

void WebContents::RequestKeyboardLock(content::WebContents* web_contents,
                                      bool esc_key_locked) {
  auto* permission_helper =
      WebContentsPermissionHelper::FromWebContents(web_contents);
  permission_helper->RequestKeyboardLockPermission(
      esc_key_locked,
      base::BindOnce(&WebContents::OnRequestKeyboardLock, WeakRef()));
}

void WebContents::CancelKeyboardLockRequest(
    content::WebContents* web_contents) {
  native_lifecycle_->exclusive_access_manager_->keyboard_lock_controller()
      ->CancelKeyboardLockRequest(web_contents);
}

bool WebContents::CheckMediaAccessPermission(
    content::RenderFrameHost* render_frame_host,
    const url::Origin& security_origin,
    blink::mojom::MediaStreamType type) {
  auto* web_contents =
      content::WebContents::FromRenderFrameHost(render_frame_host);
  auto* permission_helper =
      WebContentsPermissionHelper::FromWebContents(web_contents);
  return permission_helper->CheckMediaAccessPermission(render_frame_host,
                                                       security_origin, type);
}

void WebContents::RequestMediaAccessPermission(
    content::WebContents* web_contents,
    const content::MediaStreamRequest& request,
    content::MediaResponseCallback callback) {
  auto* permission_helper =
      WebContentsPermissionHelper::FromWebContents(web_contents);
  permission_helper->RequestMediaAccessPermission(request, std::move(callback));
}

const void* const kJavaScriptDialogManagerKey = &kJavaScriptDialogManagerKey;

content::JavaScriptDialogManager* WebContents::GetJavaScriptDialogManager(
    content::WebContents* source) {
  // Indirect these delegate methods through a helper object whose lifetime is
  // bound to that of the content::WebContents. This prevents the
  // content::WebContents from calling methods on the Electron WebContents in
  // the event that the Electron one is destroyed before the content one, as
  // happens sometimes during shutdown or when webviews are involved.
  class JSDialogManagerHelper : public content::JavaScriptDialogManager,
                                public base::SupportsUserData::Data {
   public:
    void RunJavaScriptDialog(content::WebContents* web_contents,
                             content::RenderFrameHost* rfh,
                             content::JavaScriptDialogType dialog_type,
                             const std::u16string& message_text,
                             const std::u16string& default_prompt_text,
                             DialogClosedCallback callback,
                             bool* did_suppress_message) override {
      auto* wc = WebContents::From(web_contents);
      if (wc)
        wc->RunJavaScriptDialog(web_contents, rfh, dialog_type, message_text,
                                default_prompt_text, std::move(callback),
                                did_suppress_message);
    }
    void RunBeforeUnloadDialog(content::WebContents* web_contents,
                               content::RenderFrameHost* rfh,
                               bool is_reload,
                               DialogClosedCallback callback) override {
      auto* wc = WebContents::From(web_contents);
      if (wc)
        wc->RunBeforeUnloadDialog(web_contents, rfh, is_reload,
                                  std::move(callback));
    }
    void CancelDialogs(content::WebContents* web_contents,
                       bool reset_state) override {
      auto* wc = WebContents::From(web_contents);
      if (wc)
        wc->CancelDialogs(web_contents, reset_state);
    }
  };
  if (!source->GetUserData(kJavaScriptDialogManagerKey))
    source->SetUserData(kJavaScriptDialogManagerKey,
                        std::make_unique<JSDialogManagerHelper>());

  return static_cast<JSDialogManagerHelper*>(
      source->GetUserData(kJavaScriptDialogManagerKey));
}

void WebContents::OnAudioStateChanged(bool audible) {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  gin_helper::internal::Event* event =
      gin_helper::internal::Event::New(isolate);
  v8::Local<v8::Object> event_object =
      event->GetWrapper(isolate).ToLocalChecked();
  gin::Dictionary dict(isolate, event_object);
  dict.Set("audible", audible);
  EmitWithoutEvent("audio-state-changed", event_object);
}

void WebContents::BeforeUnloadFired(bool proceed) {
  // Do nothing, we override this method just to avoid compilation error since
  // there are two virtual functions named BeforeUnloadFired.
}

void WebContents::HandleNewRenderFrame(
    content::RenderFrameHost* render_frame_host) {
  auto* rwhv = render_frame_host->GetView();
  if (!rwhv)
    return;

  // Set the background color of RenderWidgetHostView.
  auto* web_preferences = WebContentsPreferences::From(web_contents());
  if (web_preferences)
    SetBackgroundColor(web_preferences->GetBackgroundColor());

  if (!background_throttling_)
    render_frame_host->GetRenderViewHost()->SetSchedulerThrottling(false);

  auto* rwh_impl =
      static_cast<content::RenderWidgetHostImpl*>(rwhv->GetRenderWidgetHost());
  if (rwh_impl) {
    rwh_impl->disable_hidden_ = !background_throttling_;
    if (!native_lifecycle_->mouse_event_callback_) {
      native_lifecycle_->mouse_event_callback_ = base::BindRepeating(
          [](base::WeakPtr<NativeLifecycle> lifecycle,
             const blink::WebMouseEvent& event) {
            return lifecycle && lifecycle->OnMouseEvent(event);
          },
          native_lifecycle_->GetWeakPtr());
    }
    // Frames in one local root share a widget, so re-registering is expected.
    rwh_impl->RemoveMouseEventCallback(
        native_lifecycle_->mouse_event_callback_);
    rwh_impl->AddMouseEventCallback(native_lifecycle_->mouse_event_callback_);
  }

  auto* web_frame = WebFrameMain::FromRenderFrameHost(render_frame_host);
  if (web_frame)
    web_frame->MaybeSetupMojoConnection();

  // A Node.js renderer used to fetch its preload list with a sync IPC, which
  // also worked for a script context created on the frame's initial empty
  // document (first navigation still pending or cancelled, then e.g.
  // webFrameMain.executeJavaScript()). Push the list at frame creation so
  // that case still sees it; the payload is only the paths, so the extra
  // message per frame is cheap. ReadyToCommitNavigation refreshes it.
  if (!renderer_startup_data::IsFrameInSandboxedRenderer(render_frame_host)) {
    const bool allow_subframes =
        web_preferences && web_preferences->AllowsNodeIntegrationInSubFrames();
    if (!render_frame_host->GetParent() || allow_subframes)
      SendRendererStartupData(render_frame_host, GURL(url::kAboutBlankURL),
                              render_frame_host->GetLastCommittedOrigin());
  }
}

void WebContents::OnBackgroundColorChanged() {
  std::optional<SkColor> color = web_contents()->GetBackgroundColor();
  if (color.has_value()) {
    auto* const view = web_contents()->GetRenderWidgetHostView();
    static_cast<content::RenderWidgetHostViewBase*>(view)
        ->SetContentBackgroundColor(color.value());
  }
}

void WebContents::RenderFrameCreated(
    content::RenderFrameHost* render_frame_host) {
  HandleNewRenderFrame(render_frame_host);

  // RenderFrameCreated is called for speculative frames which may not be
  // used in certain cross-origin navigations. Invoking
  // RenderFrameHost::GetLifecycleState currently crashes when called for
  // speculative frames so we need to filter it out for now. Check
  // https://crbug.com/1183639 for details on when this can be removed.
  auto* rfh_impl =
      static_cast<content::RenderFrameHostImpl*>(render_frame_host);
  if (rfh_impl->lifecycle_state() ==
      content::RenderFrameHostImpl::LifecycleStateImpl::kSpeculative) {
    return;
  }

  if (render_frame_host->GetLifecycleState() ==
      content::RenderFrameHost::LifecycleState::kActive) {
    v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
    v8::HandleScope handle_scope{isolate};
    auto details = gin_helper::Dictionary::CreateEmpty(isolate);
    details.SetGetter("frame", render_frame_host);
    Emit("frame-created", details);
  }
}

void WebContents::RenderFrameDeleted(
    content::RenderFrameHost* render_frame_host) {
  // A RenderFrameHost can be deleted when:
  // - A WebContents is removed and its containing frames are disposed.
  // - An <iframe> is removed from the DOM.
  // - Cross-origin navigation creates a new RFH in a separate process which
  //   is swapped by content::RenderFrameHostManager.

  // WebFrameMain::FromRenderFrameHost(rfh) will use the RFH's FrameTreeNode ID
  // to find an existing instance of WebFrameMain. During a cross-origin
  // navigation, the deleted RFH will be the old host which was swapped out. In
  // this special case, we need to also ensure that WebFrameMain's internal RFH
  // matches before marking it as disposed.
  auto* web_frame = WebFrameMain::FromRenderFrameHost(render_frame_host);
  if (web_frame) {
    // Need to directly compare frame tokens as frames pending deletion can no
    // longer be looked up using content::RenderFrameHost::FromFrameToken().
    if (web_frame->frame_token_ == render_frame_host->GetGlobalFrameToken()) {
      web_frame->MarkRenderFrameDisposed();
    }
  }
}

void WebContents::RenderFrameHostChanged(content::RenderFrameHost* old_host,
                                         content::RenderFrameHost* new_host) {
  // During cross-origin navigation, a FrameTreeNode will swap out its RFH.
  // If an instance of WebFrameMain exists, it will need to have its RFH
  // swapped as well.
  //
  // |old_host| can be a nullptr so we use |new_host| for looking up the
  // WebFrameMain instance.
  auto* web_frame =
      WebFrameMain::FromFrameTreeNodeId(new_host->GetFrameTreeNodeId());
  if (web_frame) {
    web_frame->UpdateRenderFrameHost(new_host);
  }
}

void WebContents::FrameDeleted(content::FrameTreeNodeId frame_tree_node_id) {
  auto* web_frame = WebFrameMain::FromFrameTreeNodeId(frame_tree_node_id);
  if (web_frame)
    web_frame->Destroyed();
}

void WebContents::RenderViewDeleted(content::RenderViewHost* render_view_host) {
  if (web_contents()->GetRenderViewHost() == render_view_host) {
    // When the RVH that has been deleted is the current RVH it means that the
    // the web contents are being closed. This is communicated by this event.
    // Currently tracked by guest-window-manager.ts to destroy the
    // BrowserWindow.
    Emit("current-render-view-deleted",
         render_view_host->GetProcess()->GetID().GetUnsafeValue());
  }
}

void WebContents::PrimaryMainFrameRenderProcessGone(
    base::TerminationStatus status) {
  // This fires while RenderProcessHostImpl is still notifying observers of
  // the process death. Emit asynchronously so app code (e.g. a synchronous
  // reload() in the handler) can't re-launch the renderer from inside that
  // loop, which trips a CHECK in extensions::RendererStartupHelper. The exit
  // code is captured now because a navigation in the interim could reset it.
  content::GetUIThreadTaskRunner({})->PostTask(
      FROM_HERE, base::BindOnce(&WebContents::EmitRenderProcessGone, WeakRef(),
                                status, web_contents()->GetCrashedErrorCode()));
}

void WebContents::EmitRenderProcessGone(base::TerminationStatus status,
                                        int exit_code) {
  v8::Isolate* const isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  auto details = gin_helper::Dictionary::CreateEmpty(isolate);
  details.Set("reason", status);
  details.Set("exitCode", exit_code);

  v8::Local<v8::Object> wrapper;
  v8::Local<v8::Object> app;
  if (!GetWrapper(isolate).ToLocal(&wrapper) ||
      !App::Get()->GetWrapper(isolate).ToLocal(&app)) {
    return;
  }
  v8::Local<v8::Object> event = gin_helper::internal::Event::New(isolate)
                                    ->GetWrapper(isolate)
                                    .ToLocalChecked();
  // app first: it always was the WebContents' first listener. One callback
  // scope around both emits so that ticks and microtasks run once, after
  // both, as when one emit nested the other. The WebContents' own listeners
  // run off the saved wrapper even if an app listener destroyed it, as the
  // rest of an emit in progress did; nothing of |this| is used from here.
  node::CallbackScope callback_scope{isolate, wrapper,
                                     node::async_context{0, 0}};
  gin_helper::EmitEvent(isolate, app, "render-process-gone", event, wrapper,
                        details);
  if (base::Environment::Create()->HasVar("ELECTRON_ENABLE_LOGGING") ||
      base::CommandLine::ForCurrentProcess()->HasSwitch("enable-logging")) {
    // A hint for people debugging renderer crashes.
    v8::Local<v8::Context> context = isolate->GetCurrentContext();
    v8::Local<v8::Value> console;
    if (context->Global()
            ->Get(context, gin::StringToV8(isolate, "console"))
            .ToLocal(&console) &&
        console->IsObject()) {
      gin_helper::CallMethod(
          isolate, console.As<v8::Object>(), "info",
          base::StrCat(
              {"Renderer process ",
               gin::V8ToString(isolate, gin::ConvertToV8(isolate, status)),
               " - see "
               "https://www.electronjs.org/docs/tutorial/"
               "application-debugging for potential debugging "
               "information."}));
    }
  }
  gin_helper::EmitEvent(isolate, wrapper, "render-process-gone", event,
                        details);
}

void WebContents::MediaStartedPlaying(const MediaPlayerInfo& video_type,
                                      const content::MediaPlayerId& id) {
  Emit("media-started-playing");
}

void WebContents::MediaStoppedPlaying(
    const MediaPlayerInfo& video_type,
    const content::MediaPlayerId& id,
    content::WebContentsObserver::MediaStoppedReason reason) {
  Emit("media-paused");
}

void WebContents::DidChangeThemeColor() {
  auto theme_color = web_contents()->GetThemeColor();
  if (theme_color) {
    Emit("did-change-theme-color", electron::ToRGBHex(theme_color.value()));
  } else {
    Emit("did-change-theme-color", nullptr);
  }
}

void WebContents::DidAcquireFullscreen(content::RenderFrameHost* rfh) {
  set_fullscreen_frame(rfh);
}

void WebContents::OnWebContentsFocused(
    content::RenderWidgetHost* render_widget_host) {
  Emit("focus");
}

void WebContents::OnWebContentsLostFocus(
    content::RenderWidgetHost* render_widget_host) {
  Emit("blur");
}

void WebContents::DOMContentLoaded(
    content::RenderFrameHost* render_frame_host) {
  auto* web_frame = WebFrameMain::FromRenderFrameHost(render_frame_host);
  if (web_frame)
    web_frame->DOMContentLoaded();

  if (!render_frame_host->GetParent())
    Emit("dom-ready");
}

void WebContents::DidFinishLoad(content::RenderFrameHost* render_frame_host,
                                const GURL& validated_url) {
  bool is_main_frame = !render_frame_host->GetParent();
  int32_t frame_process_id =
      render_frame_host->GetProcess()->GetID().GetUnsafeValue();
  int frame_routing_id = render_frame_host->GetRoutingID();
  auto weak_this = WeakRef();
  Emit("did-frame-finish-load", is_main_frame, frame_process_id,
       frame_routing_id);

  // ⚠️WARNING!⚠️
  // Emit() triggers JS which can call destroy() on |this|. It's not safe to
  // assume that |this| points to valid memory at this point.
  if (is_main_frame && weak_this->Get() && web_contents()) {
    native_lifecycle_->load_url_promises_.DidFinishLoad();
    Emit("did-finish-load");
  }
}

void WebContents::DidFailLoad(content::RenderFrameHost* render_frame_host,
                              const GURL& url,
                              int error_code) {
  // See DocumentLoader::StartLoadingResponse() - when we navigate to a media
  // resource the original request for the media resource, which resulted in a
  // committed navigation, is simply discarded. The media element created
  // inside the MediaDocument then makes *another new* request for the same
  // media resource.
  bool is_media_document =
      media::IsSupportedMediaMimeType(web_contents()->GetContentsMimeType());
  if (error_code == net::ERR_ABORTED && is_media_document)
    return;

  bool is_main_frame = !render_frame_host->GetParent();
  int32_t frame_process_id =
      render_frame_host->GetProcess()->GetID().GetUnsafeValue();
  int frame_routing_id = render_frame_host->GetRoutingID();
  EmitDidFailLoad(error_code, "", url, is_main_frame, frame_process_id,
                  frame_routing_id);
}

void WebContents::EmitDidFailLoad(int error_code,
                                  std::string_view error_description,
                                  const GURL& url,
                                  bool is_main_frame,
                                  int frame_process_id,
                                  int frame_routing_id) {
  const std::string& spec = url.possibly_invalid_spec();
  native_lifecycle_->load_url_promises_.DidFailLoad(
      error_code, error_description, spec, is_main_frame);
  if (frame_process_id == -1) {
    Emit("did-fail-load", error_code, error_description, spec, is_main_frame);
  } else {
    Emit("did-fail-load", error_code, error_description, url, is_main_frame,
         frame_process_id, frame_routing_id);
  }
}

void WebContents::DidStartLoading() {
  Emit("did-start-loading");
}

void WebContents::DidStopLoading() {
  auto* web_preferences = WebContentsPreferences::From(web_contents());
  if (web_preferences && web_preferences->ShouldUsePreferredSizeMode())
    web_contents()->GetRenderViewHost()->EnablePreferredSizeMode();

  // Loading also stops when a renderer dies mid-load, reported from inside
  // RenderFrameHostImpl::RenderProcessGone. A navigation started by the app
  // while handling this event (or the loadURL() rejection it causes) would
  // replace the frame host content is still tearing down, so navigations are
  // posted until the emit returns; see PostNavigationInRendererTeardown().
  const bool in_renderer_teardown =
      std::exchange(navigation_discarded_by_process_gone_, false) ||
      !web_contents()
           ->GetPrimaryMainFrame()
           ->GetProcess()
           ->IsInitializedAndNotDead();
  base::AutoReset<bool> defer(&in_renderer_teardown_, in_renderer_teardown);
  native_lifecycle_->load_url_promises_.DidStopLoading();
  Emit("did-stop-loading");
}

bool WebContents::PostNavigationInRendererTeardown(base::OnceClosure navigate) {
  if (!in_renderer_teardown_)
    return false;
  content::GetUIThreadTaskRunner({})->PostTask(FROM_HERE, std::move(navigate));
  return true;
}

bool WebContents::EmitNavigationEvent(
    const std::string& event_name,
    content::NavigationHandle* navigation_handle) {
  bool is_main_frame = navigation_handle->IsInMainFrame();
  int frame_process_id = -1, frame_routing_id = -1;
  content::RenderFrameHost* frame_host = GetRenderFrameHost(navigation_handle);
  if (frame_host) {
    frame_process_id = frame_host->GetProcess()->GetID().GetUnsafeValue();
    frame_routing_id = frame_host->GetRoutingID();
  }
  bool is_same_document = navigation_handle->IsSameDocument();
  auto url = navigation_handle->GetURL();
  content::RenderFrameHost* initiator_frame_host =
      navigation_handle->GetInitiatorFrameToken().has_value()
          ? content::RenderFrameHost::FromFrameToken(
                content::GlobalRenderFrameHostToken(
                    navigation_handle->GetInitiatorProcessId(),
                    navigation_handle->GetInitiatorFrameToken().value()))
          : nullptr;

  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);

  gin_helper::internal::Event* event =
      gin_helper::internal::Event::New(isolate);
  v8::Local<v8::Object> event_object =
      event->GetWrapper(isolate).ToLocalChecked();

  gin_helper::Dictionary dict(isolate, event_object);
  dict.Set("url", url);
  dict.Set("isSameDocument", is_same_document);
  dict.Set("isMainFrame", is_main_frame);
  dict.Set("processId", frame_process_id);
  dict.Set("routingId", frame_routing_id);
  dict.SetGetter("frame", frame_host);
  dict.SetGetter("initiator", initiator_frame_host);

  EmitWithoutEvent(event_name, event_object, url, is_same_document,
                   is_main_frame, frame_process_id, frame_routing_id);
  return event->GetDefaultPrevented();
}

void WebContents::OnFirstNonEmptyLayout(
    content::RenderFrameHost* render_frame_host) {
  if (render_frame_host == web_contents()->GetPrimaryMainFrame()) {
    v8::Isolate* const isolate = JavascriptEnvironment::GetIsolate();
    v8::HandleScope handle_scope(isolate);
    v8::Local<v8::Object> wrapper;
    if (!GetWrapper(isolate).ToLocal(&wrapper))
      return;
    // One callback scope around both emits: the window's listeners run before
    // microtasks queued by the WebContents', as when it was a nextTick.
    node::CallbackScope callback_scope{isolate, wrapper,
                                       node::async_context{0, 0}};
    // The owner as it is before any listener runs, as the first listener saw.
    v8::Local<v8::Value> owner =
        owner_window() ? BrowserWindow::From(isolate, owner_window())
                       : v8::Local<v8::Value>(v8::Null(isolate));
    const bool notify_owner =
        owner->IsObject() &&
        !gin_helper::Destroyable::IsDestroyed(owner.As<v8::Object>());
    Emit("ready-to-show");
    // Then the window showing it, as BrowserWindow documents.
    if (notify_owner)
      gin_helper::EmitEvent(isolate, owner.As<v8::Object>(), "ready-to-show");
  }
}

void WebContents::DraggableRegionsChanged(
    const std::vector<blink::mojom::DraggableRegionPtr>& regions,
    content::WebContents* contents) {
  if (!native_lifecycle_->draggable_region_debugger_ &&
      DraggableRegionDebugger::IsEnabled()) {
    views::View* contents_view = nullptr;
    if (native_lifecycle_->inspectable_web_contents_ && !is_guest() &&
        !IsOffScreen())
      contents_view = native_lifecycle_->inspectable_web_contents_->GetView()
                          ->GetContentsView();
    native_lifecycle_->draggable_region_debugger_ =
        std::make_unique<DraggableRegionDebugger>(ID(), contents_view);
  }

  if (owner_window() && owner_window()->has_frame()) {
    if (native_lifecycle_->draggable_region_debugger_) {
      native_lifecycle_->draggable_region_debugger_->OnRegionsChanged(
          regions, nullptr, base::TimeDelta());
    }
    return;
  }

  std::optional<base::ElapsedTimer> timer;
  if (native_lifecycle_->draggable_region_debugger_)
    timer.emplace();
  draggable_region_.emplace(DraggableRegionsToSkRegion(regions));
  if (native_lifecycle_->draggable_region_debugger_) {
    native_lifecycle_->draggable_region_debugger_->OnRegionsChanged(
        regions, &*draggable_region_, timer->Elapsed());
  }
}

#if BUILDFLAG(ENABLE_PRINTING)
void WebContents::PrintCrossProcessSubframe(
    content::WebContents* web_contents,
    const gfx::Rect& rect,
    int document_cookie,
    content::RenderFrameHost* subframe_host) const {
  if (auto* client =
          printing::PrintCompositeClient::FromWebContents(web_contents)) {
    client->PrintCrossProcessSubframe(rect, document_cookie, subframe_host);
  }
}
#endif

SkRegion* WebContents::draggable_region() {
  return g_disable_draggable_regions || !draggable_region_
             ? nullptr
             : &*draggable_region_;
}

void WebContents::DidStartNavigation(
    content::NavigationHandle* navigation_handle) {
  base::AutoReset<bool> resetter(&is_safe_to_delete_, false);
  native_lifecycle_->load_url_promises_.DidStartNavigation(
      navigation_handle->GetURL().possibly_invalid_spec(),
      navigation_handle->IsSameDocument(), navigation_handle->IsInMainFrame());
  EmitNavigationEvent("did-start-navigation", navigation_handle);
}

void WebContents::DidRedirectNavigation(
    content::NavigationHandle* navigation_handle) {
  base::AutoReset<bool> resetter(&is_safe_to_delete_, false);
  EmitNavigationEvent("did-redirect-navigation", navigation_handle);
}

// Pushes the preload list (plus, for sandboxed frames, preload contents,
// process.env and helperExecPath) over an associated channel ordered before
// CommitNavigation, so the renderer never has to ask.
void WebContents::MaybeSendRendererStartupData(
    content::NavigationHandle* navigation_handle) {
  // May be null for a WebContents that never went through a
  // BrowserWindow/webContents constructor (extension pages, devtools); such a
  // WebContents has no per-WC preload but still gets session preloads + env.
  auto* web_prefs = WebContentsPreferences::From(web_contents());

  // Match RendererClientBase::ShouldLoadPreload() — only push for documents
  // that will actually run preloads / create a Node.js environment.
  content::RenderFrameHost* rfh = navigation_handle->GetRenderFrameHost();
  if (!rfh || !rfh->IsRenderFrameLive())
    return;

  const GURL& url = navigation_handle->GetURL();
  bool main_frame = navigation_handle->IsInMainFrame();
  bool allow_subframes =
      web_prefs && web_prefs->AllowsNodeIntegrationInSubFrames();
  // DevTools itself, or an extension document hosted inside the DevTools
  // front-end (a devtools_page / panel). An extension frame embedded in an
  // ordinary page is treated like any other subframe.
  bool is_devtools_like =
      url.SchemeIs("devtools") ||
      (url.SchemeIs("chrome-extension") && !main_frame &&
       rfh->GetMainFrame()->GetLastCommittedURL().SchemeIs("devtools"));
  if (!main_frame && !allow_subframes && !is_devtools_like)
    return;

  // loadURL(dataUrl, {baseURLForDataURL}) commits the data: URL as a document
  // at the base URL, so match URL filters against that. Same condition as
  // content::NavigationRequest::IsLoadDataWithBaseURL().
  const GURL& base_url = navigation_handle->GetBaseURLForDataURL();
  const bool is_load_data_with_base_url =
      navigation_handle->IsInPrimaryMainFrame() &&
      navigation_handle->GetNetErrorCode() == net::OK &&
      url.SchemeIs(url::kDataScheme) && base_url.is_valid();

  // Has a value whenever the navigation has a RenderFrameHost to commit in.
  SendRendererStartupData(
      rfh, is_load_data_with_base_url ? base_url : url,
      navigation_handle->GetOriginToCommit().value_or(url::Origin()));
}

void WebContents::SendRendererStartupData(content::RenderFrameHost* rfh,
                                          const GURL& url,
                                          const url::Origin& origin) {
  if (!rfh || !rfh->IsRenderFrameLive())
    return;

  mojom::RendererStartupDataPtr data;
  {
    // We're on the UI thread. The asar is mmap'd and offset-indexed so warm
    // reads are fast; cold reads block briefly. Crucially the renderer is NOT
    // parked waiting on us here — we haven't sent CommitNavigation yet — so
    // unlike the old sync IPC handler this can't amplify under contention.
    ScopedAllowBlockingForElectron allow_blocking;
    data = renderer_startup_data::BuildForFrame(rfh, url, origin);
  }

  // GetRemoteAssociatedInterfaces() routes over the same channel as
  // content.mojom.Frame (the navigation channel), so a push from
  // ReadyToCommitNavigation is ordered before the CommitNavigation that the
  // browser sends right after it returns, and a push from HandleNewRenderFrame
  // is ordered before anything else on the frame. The renderer's
  // ElectronApiServiceImpl — created in RenderFrameCreated, before any
  // navigation — will have cached it by the time DidCreateScriptContext fires.
  mojo::AssociatedRemote<mojom::ElectronFrame> frame_startup;
  rfh->GetRemoteAssociatedInterfaces()->GetInterface(&frame_startup);
  frame_startup->SetStartupData(std::move(data));
}

void WebContents::ReadyToCommitNavigation(
    content::NavigationHandle* navigation_handle) {
  base::AutoReset<bool> resetter(&is_safe_to_delete_, false);
  EmitNavigationEvent("-ready-to-commit-navigation", navigation_handle);

  MaybeSendRendererStartupData(navigation_handle);

  // Don't focus content in an inactive window.
  if (!owner_window())
    return;
  if (!owner_window()->IsActive())
    return;
  // Don't focus content after subframe navigations.
  if (!navigation_handle->IsInMainFrame())
    return;
  // Only focus for top-level contents.
  if (type_ != Type::kBrowserWindow)
    return;
  // Don't focus if focusOnNavigation is disabled.
  auto* prefs = WebContentsPreferences::From(web_contents());
  if (prefs && !prefs->ShouldFocusOnNavigation())
    return;
  web_contents()->SetInitialFocus();
}

void WebContents::DidFinishNavigation(
    content::NavigationHandle* navigation_handle) {
  if (native_lifecycle_->owner_window_) {
    native_lifecycle_->owner_window_->NotifyLayoutWindowControlsOverlay();
  }

  if (navigation_handle->GetNavigationDiscardReason() ==
      content::NavigationDiscardReason::kRenderProcessGone) {
    // The frame whose process died may not be the primary main frame (a
    // speculative frame host, for one), so tell DidStopLoading explicitly.
    navigation_discarded_by_process_gone_ = true;
  }

  if (!navigation_handle->HasCommitted())
    return;

  bool is_main_frame = navigation_handle->IsInMainFrame();
  content::RenderFrameHost* frame_host =
      navigation_handle->GetRenderFrameHost();
  int frame_process_id = -1, frame_routing_id = -1;
  if (frame_host) {
    frame_process_id = frame_host->GetProcess()->GetID().GetUnsafeValue();
    frame_routing_id = frame_host->GetRoutingID();
  }
  if (!navigation_handle->IsErrorPage()) {
    auto url = navigation_handle->GetURL();
    bool is_same_document = navigation_handle->IsSameDocument();
    if (is_same_document) {
      native_lifecycle_->load_url_promises_.DidNavigateInPage();
      Emit("did-navigate-in-page", url, is_main_frame, frame_process_id,
           frame_routing_id);
    } else {
      const net::HttpResponseHeaders* http_response =
          navigation_handle->GetResponseHeaders();
      std::string http_status_text;
      int http_response_code = -1;
      if (http_response) {
        http_status_text = http_response->GetStatusText();
        http_response_code = http_response->response_code();
      }
      Emit("did-frame-navigate", url, http_response_code, http_status_text,
           is_main_frame, frame_process_id, frame_routing_id);
      if (is_main_frame) {
        // Ensure zoom is updated before JS handlers see the event.
        if (auto* zc = GetZoomController())
          zc->ProcessNavigationZoom(navigation_handle);
        Emit("did-navigate", url, http_response_code, http_status_text);
      }
    }

    content::NavigationEntry* entry = navigation_handle->GetNavigationEntry();

    // This check is needed due to an issue in Chromium
    // Upstream is open to patching:
    // https://bugs.chromium.org/p/chromium/issues/detail?id=1178663
    // If a history entry has been made and the forward/back call has been
    // made, proceed with setting the new title
    if (is_main_frame && entry &&
        (navigation_handle->GetPageTransition() &
         ui::PAGE_TRANSITION_FORWARD_BACK))
      NotifyPageTitleUpdated(entry, is_same_document);

    if (is_guest())
      Emit("load-commit", url, is_main_frame);
  } else {
    auto url = navigation_handle->GetURL();
    int code = navigation_handle->GetNetErrorCode();
    auto description = net::ErrorToShortString(code);
    Emit("did-fail-provisional-load", code, description, url, is_main_frame,
         frame_process_id, frame_routing_id);

    // Do not emit "did-fail-load" for canceled requests.
    if (code != net::ERR_ABORTED) {
      util::EmitWarning(
          base::StrCat({"Failed to load URL: ", url.possibly_invalid_spec(),
                        " with error: ", description}),
          "electron");
      EmitDidFailLoad(code, description, url, is_main_frame, frame_process_id,
                      frame_routing_id);
    }
  }
}

void WebContents::NotifyPageTitleUpdated(
    const content::NavigationEntry* entry,
    bool from_same_document_history_navigation) {
  std::u16string final_title;
  bool explicit_set = true;
  if (entry) {
    const auto& title = entry->GetTitle();
    const auto& url = entry->GetURL();
    if (url.SchemeIsFile() && title.empty()) {
      final_title = base::UTF8ToUTF16(url.ExtractFileName());
      explicit_set = false;
    } else {
      final_title = title;
    }
  } else {
    final_title = web_contents()->GetTitle();
  }
  observers_.Notify(&ExtendedWebContentsObserver::OnPageTitleUpdated,
                    final_title, explicit_set,
                    from_same_document_history_navigation);
  Emit("page-title-updated", final_title, explicit_set);
}

void WebContents::TitleWasSet(content::NavigationEntry* entry) {
  NotifyPageTitleUpdated(entry, false);
}

void WebContents::DidUpdateFaviconURL(
    content::RenderFrameHost* render_frame_host,
    const std::vector<blink::mojom::FaviconURLPtr>& urls,
    blink::mojom::FaviconUpdateReason reason) {
  base::flat_set<GURL> unique_urls;
  unique_urls.reserve(std::size(urls));
  for (const auto& iter : urls) {
    if (iter->icon_type == blink::mojom::FaviconIconType::kFavicon &&
        iter->icon_url.is_valid())
      unique_urls.insert(iter->icon_url);
  }
  // Only emit if favicon URLs actually changed
  if (unique_urls == last_favicon_urls_)
    return;
  last_favicon_urls_ = unique_urls;

  Emit("page-favicon-updated", unique_urls);
}

void WebContents::DevToolsReloadPage() {
  auto weak_this = WeakRef();
  v8::Isolate* const isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  v8::Local<v8::Object> wrapper;
  if (!GetWrapper(isolate).ToLocal(&wrapper))
    return;
  // reload() used to run from the event's first listener: same scope.
  node::CallbackScope callback_scope{isolate, wrapper,
                                     node::async_context{0, 0}};
  Reload();
  if (weak_this->Get() && web_contents())
    Emit("devtools-reload-page");
}

void WebContents::DevToolsFocused() {
  Emit("devtools-focused");
}

void WebContents::DevToolsOpened() {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  DCHECK(native_lifecycle_->inspectable_web_contents_);

  // GetDevToolsWebContents() can be null here when DevTools were closed
  // re-entrantly during InspectableWebContents::LoadCompleted() — e.g. when
  // a JS handler for `devtools-focused` (fired from the activate path inside
  // SetIsDocked) calls closeDevTools() before LoadCompleted finishes.
  content::WebContents* const dtwc = GetDevToolsWebContents();
  if (!dtwc)
    return;

  auto* contents = FromOrCreate(isolate, dtwc);
  v8::Local<v8::Object> wrapper;
  if (!contents->GetWrapper(isolate).ToLocal(&wrapper))
    return;
  devtools_web_contents_.Reset(isolate, wrapper);

  // Set inspected tabID.
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "setInspectedTabId", base::Value(ID()));

  // Inherit owner window in devtools when it doesn't have one.
  bool has_window = dtwc->GetUserData(NativeWindowRelay::UserDataKey());
  if (native_lifecycle_->owner_window_ && !has_window) {
    DCHECK(!native_lifecycle_->owner_window_.WasInvalidated());
    DCHECK_EQ(contents->owner_window(), nullptr);
    contents->SetOwnerWindow(dtwc, owner_window());
  }

  Emit("devtools-opened");
}

void WebContents::DevToolsClosed() {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);
  devtools_web_contents_.Reset();

  Emit("devtools-closed");
}

void WebContents::DevToolsResized() {
  observers_.Notify(&ExtendedWebContentsObserver::OnDevToolsResized);
}

void WebContents::SetOwnerWindow(NativeWindow* owner_window) {
  SetOwnerWindow(GetWebContents(), owner_window);
}

void WebContents::SetOwnerBaseWindow(std::optional<BaseWindow*> owner_window) {
  SetOwnerWindow(GetWebContents(),
                 owner_window ? (*owner_window)->window() : nullptr);
}

void WebContents::SetOwnerWindow(content::WebContents* web_contents,
                                 NativeWindow* owner_window) {
  native_lifecycle_->background_throttling_registration_.RunAndReset();

  if (owner_window) {
    native_lifecycle_->owner_window_ = owner_window->GetWeakPtr();
    // A WebContentsView can move to another window, so point an existing relay
    // at the new window rather than keeping the first one.
    if (auto* relay = NativeWindowRelay::FromWebContents(web_contents)) {
      relay->SetNativeWindow(owner_window->GetWeakPtr());
    } else {
      NativeWindowRelay::CreateForWebContents(web_contents,
                                              owner_window->GetWeakPtr());
    }
    native_lifecycle_->background_throttling_registration_ =
        owner_window->RegisterBackgroundThrottlingSource(
            native_lifecycle_.get());
  } else {
    native_lifecycle_->owner_window_ = nullptr;
    web_contents->RemoveUserData(NativeWindowRelay::UserDataKey());
  }
  auto* osr_wcv = GetOffScreenWebContentsView();
  if (osr_wcv)
    osr_wcv->SetNativeWindow(owner_window);

  // Attached <webview> guests and the built-in DevTools frontend took their
  // window from this WebContents, so they follow it to its new one. An
  // undocked frontend stays open after this view is detached, so it keeps its
  // owner when there is no new window. An app frontend from
  // setDevToolsWebContents() may live in its own window, so it is left alone.
  // Collect the guests first so a re-entrant attach or detach can't
  // invalidate the WebViewManager iteration.
  std::vector<base::WeakPtr<content::WebContents>> guests;
  if (auto* manager = WebViewManager::GetWebViewManager(web_contents)) {
    manager->ForEachGuest(web_contents, [&](content::WebContents* guest) {
      guests.push_back(guest->GetWeakPtr());
      return false;
    });
  }
  for (const auto& guest : guests) {
    if (auto* api_guest = WebContents::From(guest.get()))
      api_guest->SetOwnerWindow(owner_window);
  }
  if (auto* iwc = inspectable_web_contents(); iwc && owner_window) {
    if (auto* devtools = iwc->managed_devtools_web_contents()) {
      if (auto* api_devtools = WebContents::From(devtools))
        api_devtools->SetOwnerWindow(devtools, owner_window);
    }
  }

  // Replay an openDevTools() that was waiting for this owner.
  if (owner_window)
    FlushPendingDevToolsOpen();
}

void WebContents::FlushPendingDevToolsOpen() {
  if (!pending_devtools_open_)
    return;
  // Clear the request before showing, in case anything re-enters.
  PendingDevToolsOpen pending =
      std::exchange(pending_devtools_open_, std::nullopt).value();
  ShowDevToolsNow(pending.mode, pending.activate, pending.title);

  // ShowDevTools() has attached the page's agent synchronously, so an inspect
  // target recorded while the open was pending can be applied right away.
  auto* inspectable = native_lifecycle_->inspectable_web_contents_.get();
  if (!inspectable)
    return;
  if (pending.attach_agent_id) {
    // The worker may have gone away meanwhile; the page stays attached then.
    if (auto host =
            content::DevToolsAgentHost::GetForId(*pending.attach_agent_id))
      inspectable->AttachTo(std::move(host));
  } else if (pending.inspect_point) {
    inspectable->InspectElement(pending.inspect_point->x(),
                                pending.inspect_point->y());
  }
}

content::WebContents* WebContents::GetWebContents() const {
  if (!native_lifecycle_->inspectable_web_contents_)
    return nullptr;
  return native_lifecycle_->inspectable_web_contents_->GetWebContents();
}

content::WebContents* WebContents::GetDevToolsWebContents() const {
  if (!native_lifecycle_->inspectable_web_contents_)
    return nullptr;
  return native_lifecycle_->inspectable_web_contents_->GetDevToolsWebContents();
}

content::WebContents* WebContents::GetOpenDevToolsWebContents() const {
  return devtools_web_contents_.IsEmpty() ? nullptr : GetDevToolsWebContents();
}

void WebContents::WebContentsDestroyed() {
  if (destroyed_)
    return;
  destroyed_ = true;
  weak_factory_.Invalidate();
  DetachNativeCallbacks();
  keep_alive_.Clear();
  GetAllWebContents().Remove(id_);
  Observe(nullptr);
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Object> wrapper;
  if (GetWrapper(isolate).ToLocal(&wrapper)) {
    gin_helper::Destroyable::MarkDestroyed(isolate, this);
    native_lifecycle_->load_url_promises_.DidStopLoading();
    Emit("destroyed");
  } else {
    native_lifecycle_->load_url_promises_.DidStopLoading();
  }
}

void WebContents::NavigationEntryCommitted(
    const content::LoadCommittedDetails& details) {
  Emit("navigation-entry-committed", details.entry->GetURL(),
       details.is_same_document, details.did_replace_entry);
}

bool WebContents::GetBackgroundThrottling() const {
  return background_throttling_;
}

void WebContents::SetBackgroundThrottling(bool allowed) {
  background_throttling_ = allowed;

  if (native_lifecycle_->owner_window_) {
    native_lifecycle_->owner_window_->UpdateBackgroundThrottlingState();
  }

  auto* rfh = web_contents()->GetPrimaryMainFrame();
  if (!rfh)
    return;

  auto* rwhv = rfh->GetView();
  if (!rwhv)
    return;

  auto* rwh_impl =
      static_cast<content::RenderWidgetHostImpl*>(rwhv->GetRenderWidgetHost());
  if (!rwh_impl)
    return;

  // HandleNewRenderFrame() applied the setting to every frame, so every local
  // root (cross-process iframe) has its own widget and RenderView carrying it;
  // update them all, but leave inner WebContents (guests) to their own setting.
  rfh->ForEachRenderFrameHostWithAction(
      [this, allowed](content::RenderFrameHost* frame) {
        if (content::WebContents::FromRenderFrameHost(frame) != web_contents())
          return content::RenderFrameHost::FrameIterationAction::kSkipChildren;
        if (auto* view = frame->GetView()) {
          if (auto* rwh = static_cast<content::RenderWidgetHostImpl*>(
                  view->GetRenderWidgetHost())) {
            rwh->disable_hidden_ = !allowed;
          }
        }
        frame->GetRenderViewHost()->SetSchedulerThrottling(allowed);
        return content::RenderFrameHost::FrameIterationAction::kContinue;
      });

  auto* rfh_impl = static_cast<content::RenderFrameHostImpl*>(rfh);
  auto* rwhv_base = static_cast<content::RenderWidgetHostViewBase*>(rwhv);
  if (!allowed && rwh_impl->IsHidden()) {
    // Un-hide through the view rather than calling
    // RenderWidgetHostImpl::WasShown() directly, so that the platform view
    // (and on macOS the BrowserCompositorMac / DelegatedFrameHost) also
    // learns the widget is now producing frames. Bypassing the view leaves the
    // DelegatedFrameHost embedding a stale LocalSurfaceId that the renderer no
    // longer submits to; when the window is later shown, the "already shown"
    // host makes the view skip its show handling and the surface is never
    // embedded, so the window stays blank until a resize allocates a new id.
    // kHiddenButPainting is the same state content uses for a hidden but
    // captured WebContents: the widget renders, the page stays hidden.
    //
    // Guest (<webview>) main frames are child-frame views: their surface is
    // embedded by the embedder's renderer, so there is no browser-side
    // compositor state to keep in sync, and their ShowWithVisibility()
    // refuses to show a frame the embedder has hidden (display: none). Keep
    // the direct WasShown() for them so behavior there is unchanged.
    if (rwhv_base->IsRenderWidgetHostViewChildFrame()) {
      rwh_impl->WasShown({});
    } else {
      rwhv_base->ShowWithVisibility(
          content::PageVisibilityState::kHiddenButPainting);
    }
    rfh_impl->SetVisibilityForChildViews(true);
  } else if (allowed && !rwh_impl->IsHidden()) {
    // Undo the above. While throttling was off the widgets were kept shown
    // (by the branch above, or because disable_hidden_ swallowed a
    // WasHidden()), and content only hides them again on the next visibility
    // transition, so a page that is already hidden/occluded would keep
    // producing frames. Mirror SetPrimaryMainFrameViewVisibility() for the
    // current visibility; captured / PiP pages (kHiddenButPainting) stay.
    auto* web_contents_impl =
        static_cast<content::WebContentsImpl*>(web_contents());
    if (web_contents_impl->GetPageVisibilityState() ==
        content::PageVisibilityState::kHidden) {
      if (rwhv_base->IsRenderWidgetHostViewChildFrame()) {
        rwh_impl->WasHidden();
      } else if (web_contents_impl->GetVisibility() ==
                 content::Visibility::OCCLUDED) {
        rwhv_base->WasOccluded();
      } else {
        rwhv_base->Hide();
      }
      rfh_impl->SetVisibilityForChildViews(false);
    }
  }
}

std::string WebContents::GetColorScheme() const {
  if (!preferred_color_scheme_)
    return "inherit";

  return *preferred_color_scheme_ == blink::mojom::PreferredColorScheme::kDark
             ? "dark"
             : "light";
}

void WebContents::SetColorScheme(gin::Arguments* args) {
  std::string color_scheme = "inherit";
  if (args->Length() > 0 && !args->PeekNext()->IsUndefined()) {
    if (!args->GetNext(&color_scheme))
      color_scheme.clear();
  }

  std::optional<blink::mojom::PreferredColorScheme> preferred_color_scheme;
  if (color_scheme == "light") {
    preferred_color_scheme = blink::mojom::PreferredColorScheme::kLight;
  } else if (color_scheme == "dark") {
    preferred_color_scheme = blink::mojom::PreferredColorScheme::kDark;
  } else if (color_scheme != "inherit") {
    args->ThrowTypeError(
        "colorScheme must be one of 'inherit', 'light', or 'dark'");
    return;
  }

  if (preferred_color_scheme_ == preferred_color_scheme)
    return;

  preferred_color_scheme_ = preferred_color_scheme;
  web_contents()->NotifyPreferencesChanged();
}

int32_t WebContents::GetProcessID() const {
  return web_contents()
      ->GetPrimaryMainFrame()
      ->GetProcess()
      ->GetID()
      .GetUnsafeValue();
}

base::ProcessId WebContents::GetOSProcessID() const {
  const auto& process =
      web_contents()->GetPrimaryMainFrame()->GetProcess()->GetProcess();
  return process.IsValid() ? process.Pid() : base::kNullProcessId;
}

v8::Local<v8::Value> WebContents::Clone(v8::Isolate* isolate) {
  auto new_contents = web_contents()->Clone();
  DCHECK(new_contents);

  // Copy WebContentsPreferences from the original WebContents to the cloned one
  v8::Local<v8::Value> current_prefs = GetLastWebPreferences(isolate);
  gin_helper::Dictionary pref_dict;
  gin::ConvertFromV8(isolate, gin::ConvertToV8(isolate, current_prefs),
                     &pref_dict);
  WebContentsPreferences::CreateForWebContents(new_contents.get(), pref_dict);

  // Use CreateAndTake to properly take ownership of the cloned WebContents
  // and create a new wrapper with the appropriate type
  auto* contents = CreateAndTake(isolate, std::move(new_contents), type_);

  // We call HandleNewRenderFrame here as at this point the empty "about:blank"
  // render frame has already been created. This ensures that preferences like
  // background color, scheduler throttling, and Mojo connection are properly
  // set up for the cloned WebContents.
  auto* frame = contents->MainFrame();
  if (frame) {
    contents->HandleNewRenderFrame(frame);
  }

  v8::Local<v8::Object> wrapper;
  if (!contents->GetWrapper(isolate).ToLocal(&wrapper)) {
    contents->Destroy();
    return v8::Null(isolate);
  }
  return wrapper;
}

GURL WebContents::GetURL() const {
  return web_contents()->GetLastCommittedURL();
}

v8::Local<v8::Promise> WebContents::LoadURL(gin::Arguments* args,
                                            const std::string& url_string) {
  v8::Local<v8::Promise> promise =
      native_lifecycle_->load_url_promises_.Add(args->isolate(), url_string);
  auto options = gin_helper::Dictionary::CreateEmpty(args->isolate());
  args->GetNext(&options);

  GURL url(url_string);
  if (!url.is_valid() || url.spec().size() > url::kMaxURLChars) {
    EmitDidFailLoad(net::ERR_INVALID_URL,
                    net::ErrorToShortString(net::ERR_INVALID_URL), url, true);
    return promise;
  }

  content::NavigationController::LoadURLParams params(url);

  if (!options.Get("httpReferrer", &params.referrer)) {
    GURL http_referrer;
    if (options.Get("httpReferrer", &http_referrer))
      params.referrer =
          content::Referrer(http_referrer.GetAsReferrer(),
                            network::mojom::ReferrerPolicy::kDefault);
  }

  std::string user_agent;
  if (options.Get("userAgent", &user_agent))
    SetUserAgent(user_agent);

  std::string extra_headers;
  if (options.Get("extraHeaders", &extra_headers))
    params.extra_headers = extra_headers;

  scoped_refptr<network::ResourceRequestBody> body;
  if (options.Get("postData", &body)) {
    params.post_data = body;
    params.load_type = content::NavigationController::LOAD_TYPE_HTTP_POST;
  }

  GURL base_url_for_data_url;
  if (options.Get("baseURLForDataURL", &base_url_for_data_url)) {
    params.base_url_for_data_url = std::move(base_url_for_data_url);
    params.load_type = content::NavigationController::LOAD_TYPE_DATA;
  }

  if (options.ValueOrDefault("reloadIgnoringCache", false)) {
    params.reload_type = content::ReloadType::BYPASSING_CACHE;
  }

  params.transition_type = ui::PageTransitionFromInt(
      ui::PAGE_TRANSITION_TYPED | ui::PAGE_TRANSITION_FROM_ADDRESS_BAR);
  params.override_user_agent = content::NavigationController::UA_OVERRIDE_TRUE;

  // It's not safe to start a new navigation or otherwise discard the current
  // one while the call that started it is still on the stack. See
  // http://crbug.com/347742.
  auto& ctrl_impl = static_cast<content::NavigationControllerImpl&>(
      web_contents()->GetController());
  if (!is_safe_to_delete_ || ctrl_impl.in_navigate_to_pending_entry()) {
    EmitDidFailLoad(net::ERR_FAILED, net::ErrorToShortString(net::ERR_FAILED),
                    url, true);
    return promise;
  }

  if (in_renderer_teardown_) {
    content::GetUIThreadTaskRunner({})->PostTask(
        FROM_HERE, base::BindOnce(&WebContents::LoadURLWithParams, WeakRef(),
                                  std::move(params)));
    return promise;
  }
  LoadURLWithParams(std::move(params));
  return promise;
}

void WebContents::LoadURLWithParams(
    content::NavigationController::LoadURLParams params) {
  if (web_contents()->NeedToFireBeforeUnloadOrUnloadEvents())
    pending_unload_url_ = params.url;

  // Calling LoadURLWithParams() can trigger JS which destroys |this|.
  auto weak_this = WeakRef();

  // Discard non-committed entries to ensure we don't re-use a pending entry.
  web_contents()->GetController().DiscardNonCommittedEntries();
  web_contents()->GetController().LoadURLWithParams(params);

  // ⚠️WARNING!⚠️
  // LoadURLWithParams() triggers JS events which can call destroy() on |this|.
  // It's not safe to assume that |this| points to valid memory at this point.
  if (!weak_this->Get() || !web_contents())
    return;

  // Required to make beforeunload handler work.
  NotifyUserActivation();
}

// TODO(MarshallOfSound): Figure out what we need to do with post data here, I
// believe the default behavior when we pass "true" is to phone out to the
// delegate and then the controller expects this method to be called again with
// "false" if the user approves the reload.  For now this would result in
// ".reload()" calls on POST data domains failing silently.  Passing false would
// result in them succeeding, but reposting which although more correct could be
// considering a breaking change.
void WebContents::Reload() {
  if (PostNavigationInRendererTeardown(
          base::BindOnce(&WebContents::Reload, WeakRef())))
    return;
  web_contents()->GetController().Reload(content::ReloadType::NORMAL,
                                         /* check_for_repost */ true);
}

void WebContents::ReloadIgnoringCache() {
  if (PostNavigationInRendererTeardown(
          base::BindOnce(&WebContents::ReloadIgnoringCache, WeakRef())))
    return;
  web_contents()->GetController().Reload(content::ReloadType::BYPASSING_CACHE,
                                         /* check_for_repost */ true);
}

void WebContents::DownloadURL(const GURL& url, gin::Arguments* args) {
  std::map<std::string, std::string> headers;
  gin_helper::Dictionary options;
  if (args->GetNext(&options)) {
    if (options.Has("headers") && !options.Get("headers", &headers)) {
      args->ThrowTypeError("Invalid value for headers - must be an object");
      return;
    }
  }

  GURL download_url = url;
  std::u16string asar_file_name;
  const bool from_asar =
      asar::GetExtractedFileURL(url, &download_url, &asar_file_name);
  std::unique_ptr<download::DownloadUrlParameters> download_params(
      content::DownloadRequestUtils::CreateDownloadForWebContentsMainFrame(
          web_contents(), download_url, MISSING_TRAFFIC_ANNOTATION));
  if (from_asar) {
    // The suggested name is dropped when a page initiator is set.
    download_params->set_suggested_name(asar_file_name);
    download_params->set_initiator(std::nullopt);
  }
  for (const auto& [name, value] : headers) {
    if (base::ToLowerASCII(name) ==
        base::ToLowerASCII(net::HttpRequestHeaders::kReferer)) {
      // Setting a Referer header with HTTPS scheme while the download URL's
      // scheme is HTTP might lead to download failure.
      download_params->set_referrer(GURL(value));
      continue;
    }
    download_params->add_request_header(name, value);
  }

  auto* download_manager =
      web_contents()->GetBrowserContext()->GetDownloadManager();
  download_manager->DownloadUrl(std::move(download_params));
}

std::u16string WebContents::GetTitle() const {
  return web_contents()->GetTitle();
}

bool WebContents::IsLoading() const {
  return web_contents()->IsLoading();
}

bool WebContents::IsLoadingMainFrame() const {
  return web_contents()->ShouldShowLoadingUI();
}

bool WebContents::IsWaitingForResponse() const {
  return web_contents()->IsWaitingForResponse();
}

void WebContents::Stop() {
  web_contents()->Stop();
}

bool WebContents::CanGoBack() const {
  return web_contents()->GetController().CanGoBack();
}

void WebContents::GoBack() {
  if (PostNavigationInRendererTeardown(
          base::BindOnce(&WebContents::GoBack, WeakRef())))
    return;
  if (CanGoBack())
    web_contents()->GetController().GoBack();
}

bool WebContents::CanGoForward() const {
  return web_contents()->GetController().CanGoForward();
}

void WebContents::GoForward() {
  if (PostNavigationInRendererTeardown(
          base::BindOnce(&WebContents::GoForward, WeakRef())))
    return;
  if (CanGoForward())
    web_contents()->GetController().GoForward();
}

bool WebContents::CanGoToOffset(int offset) const {
  return web_contents()->GetController().CanGoToOffset(offset);
}

void WebContents::GoToOffset(int offset) {
  if (PostNavigationInRendererTeardown(
          base::BindOnce(&WebContents::GoToOffset, WeakRef(), offset)))
    return;
  if (CanGoToOffset(offset))
    web_contents()->GetController().GoToOffset(offset);
}

bool WebContents::CanGoToIndex(int index) const {
  return index >= 0 && index < GetHistoryLength();
}

void WebContents::GoToIndex(int index) {
  if (PostNavigationInRendererTeardown(
          base::BindOnce(&WebContents::GoToIndex, WeakRef(), index)))
    return;
  if (CanGoToIndex(index))
    web_contents()->GetController().GoToIndex(index);
}

int WebContents::GetActiveIndex() const {
  return web_contents()->GetController().GetCurrentEntryIndex();
}

content::NavigationEntry* WebContents::GetNavigationEntryAtIndex(
    int index) const {
  return web_contents()->GetController().GetEntryAtIndex(index);
}

bool WebContents::RemoveNavigationEntryAtIndex(int index) {
  if (!CanGoToIndex(index))
    return false;

  return web_contents()->GetController().RemoveEntryAtIndex(index);
}

std::vector<content::NavigationEntry*> WebContents::GetHistory() const {
  const int history_length = GetHistoryLength();
  auto& controller = web_contents()->GetController();

  // If the history is empty, it contains only one entry and that is
  // "InitialEntry"
  if (history_length == 1 && controller.GetEntryAtIndex(0)->IsInitialEntry())
    return {};

  std::vector<content::NavigationEntry*> history;
  history.reserve(history_length);

  for (int i = 0; i < history_length; i++)
    history.push_back(controller.GetEntryAtIndex(i));

  return history;
}

v8::Local<v8::Promise> WebContents::RestoreHistory(
    v8::Isolate* isolate,
    gin_helper::ErrorThrower thrower,
    int index,
    const std::vector<v8::Local<v8::Value>>& entries) {
  // What loadURL() would return for the entry being restored.
  std::string url;
  if (index >= 0 && static_cast<size_t>(index) < entries.size() &&
      entries[index]->IsObject()) {
    gin::Dictionary(isolate, entries[index].As<v8::Object>()).Get("url", &url);
  }
  v8::Local<v8::Promise> promise =
      native_lifecycle_->load_url_promises_.Add(isolate, url);
  if (!web_contents()
           ->GetController()
           .GetLastCommittedEntry()
           ->IsInitialEntry()) {
    thrower.ThrowError(
        "Cannot restore history on webContents that have previously loaded "
        "a page.");
    return promise;
  }

  auto navigation_entries =
      std::vector<std::unique_ptr<content::NavigationEntry>>{};
  navigation_entries.reserve(entries.size());

  blink::UserAgentOverride ua_override;
  ua_override.ua_string_override = GetUserAgent();

  for (const auto& entry : entries) {
    content::NavigationEntry* nav_entry = nullptr;
    if (!gin::Converter<content::NavigationEntry*>::FromV8(isolate, entry,
                                                           &nav_entry) ||
        !nav_entry) {
      // Invalid entry, bail out early
      thrower.ThrowError(
          "Failed to restore navigation history: Invalid navigation entry at "
          "index " +
          base::NumberToString(index) + ".");
      return promise;
    }

    nav_entry->SetIsOverridingUserAgent(
        !ua_override.ua_string_override.empty());
    navigation_entries.emplace_back(nav_entry);
  }

  if (!navigation_entries.empty()) {
    web_contents()->SetUserAgentOverride(ua_override, false);
    web_contents()->GetController().Restore(
        index, content::RestoreType::kRestored, &navigation_entries);
    web_contents()->GetController().LoadIfNecessary();
  }
  return promise;
}

void WebContents::ClearHistory() {
  // In some rare cases (normally while there is no real history) we are in a
  // state where we can't prune navigation entries
  if (web_contents()->GetController().CanPruneAllButLastCommitted()) {
    web_contents()->GetController().PruneAllButLastCommitted();
  }
}

int WebContents::GetHistoryLength() const {
  return web_contents()->GetController().GetEntryCount();
}

const std::string WebContents::GetWebRTCIPHandlingPolicy() const {
  return blink::ToString(
      web_contents()->GetMutableRendererPrefs()->webrtc_ip_handling_policy);
}

void WebContents::SetWebRTCIPHandlingPolicy(
    const std::string& webrtc_ip_handling_policy) {
  if (GetWebRTCIPHandlingPolicy() == webrtc_ip_handling_policy)
    return;
  web_contents()->GetMutableRendererPrefs()->webrtc_ip_handling_policy =
      blink::ToWebRTCIPHandlingPolicy(webrtc_ip_handling_policy);

  web_contents()->SyncRendererPrefs();
}

bool WebContents::IsCaretBrowsingEnabled() const {
  return web_contents()->GetMutableRendererPrefs()->caret_browsing_enabled;
}

// The renderer preference alone only makes Blink draw the caret; a screen
// reader reports its position only while ui::AXPlatform is told too. AXPlatform
// is process-wide, so a count drives it: mirroring one instance's value would
// let one window disabling caret browsing degrade accessibility in another.
void WebContents::ReconcileCaretBrowsingCount(bool enabled) {
  native_lifecycle_->ReconcileCaretBrowsingCount(enabled);
}

void WebContents::SetCaretBrowsingEnabled(bool enabled) {
  auto* prefs = web_contents()->GetMutableRendererPrefs();
  const bool pref_changed = prefs->caret_browsing_enabled != enabled;

  // Reconcile before the early return below. An inherited-but-uncounted
  // preference (see InitWithWebContents) means the preference and the
  // count can disagree, so a no-op for the preference is not one for the count.
  ReconcileCaretBrowsingCount(enabled);

  if (!pref_changed)
    return;
  prefs->caret_browsing_enabled = enabled;
  web_contents()->SyncRendererPrefs();
}

v8::Local<v8::Value> WebContents::GetWebRTCUDPPortRange(
    v8::Isolate* isolate) const {
  auto* prefs = web_contents()->GetMutableRendererPrefs();

  auto dict = gin_helper::Dictionary::CreateEmpty(isolate);
  dict.Set("min", static_cast<uint32_t>(prefs->webrtc_udp_min_port));
  dict.Set("max", static_cast<uint32_t>(prefs->webrtc_udp_max_port));
  return dict.GetHandle();
}

void WebContents::SetWebRTCUDPPortRange(gin::Arguments* args) {
  uint32_t min = 0, max = 0;
  gin_helper::Dictionary range;

  if (!args->GetNext(&range) || !range.Get("min", &min) ||
      !range.Get("max", &max)) {
    gin_helper::ErrorThrower(args->isolate())
        .ThrowError("'min' and 'max' are both required");
    return;
  }

  if ((0 == min && 0 != max) || max > UINT16_MAX) {
    gin_helper::ErrorThrower(args->isolate())
        .ThrowError(
            "'min' and 'max' must be in the (0, 65535] range or [0, 0]");
    return;
  }
  if (min > max) {
    gin_helper::ErrorThrower(args->isolate())
        .ThrowError("'max' must be greater than or equal to 'min'");
    return;
  }

  auto* prefs = web_contents()->GetMutableRendererPrefs();

  if (prefs->webrtc_udp_min_port == static_cast<uint16_t>(min) &&
      prefs->webrtc_udp_max_port == static_cast<uint16_t>(max)) {
    return;
  }

  prefs->webrtc_udp_min_port = min;
  prefs->webrtc_udp_max_port = max;

  web_contents()->SyncRendererPrefs();
}

std::string WebContents::GetMediaSourceID(
    content::WebContents* request_web_contents) {
  auto* frame_host = web_contents()->GetPrimaryMainFrame();
  if (!frame_host)
    return {};

  content::DesktopMediaID media_id(
      content::DesktopMediaID::TYPE_WEB_CONTENTS,
      content::DesktopMediaID::kNullId,
      content::WebContentsMediaCaptureId(
          frame_host->GetProcess()->GetDeprecatedID(),
          frame_host->GetRoutingID()));

  auto* request_frame_host = request_web_contents->GetPrimaryMainFrame();
  if (!request_frame_host)
    return {};

  std::string id =
      content::DesktopStreamsRegistry::GetInstance()->RegisterStream(
          request_frame_host->GetProcess()->GetDeprecatedID(),
          request_frame_host->GetRoutingID(),
          url::Origin::Create(request_frame_host->GetLastCommittedURL()
                                  .DeprecatedGetOriginAsURL()),
          media_id, content::kRegistryStreamTypeTab);

  return id;
}

std::string WebContents::GetOrCreateDevToolsTargetId() {
  auto agent_host = content::DevToolsAgentHost::GetOrCreateFor(web_contents());
  return agent_host->GetId();
}

bool WebContents::IsCrashed() const {
  return web_contents()->IsCrashed();
}

void WebContents::ForcefullyCrashRenderer() {
  content::RenderWidgetHostView* view =
      web_contents()->GetRenderWidgetHostView();
  if (!view)
    return;

  content::RenderWidgetHost* rwh = view->GetRenderWidgetHost();
  if (!rwh)
    return;

  content::RenderProcessHost* rph = rwh->GetProcess();
  if (rph) {
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
    // A generic |CrashDumpHungChildProcess()| is not implemented for Linux.
    // Instead we send an explicit IPC to crash on the renderer's IO thread.
    rph->CrashHungProcess();
#else
    // Try to generate a crash report for the hung process.
#if !IS_MAS_BUILD()
    CrashDumpHungChildProcess(rph->GetProcess().Handle());
#endif
    rph->Shutdown(content::RESULT_CODE_HUNG);
#endif
  }
}

void WebContents::SetUserAgent(const std::string& user_agent) {
  blink::UserAgentOverride ua_override;
  ua_override.ua_string_override = user_agent;
  if (!user_agent.empty())
    ua_override.ua_metadata_override = embedder_support::GetUserAgentMetadata();

  web_contents()->SetUserAgentOverride(ua_override, false);
}

std::string WebContents::GetUserAgent() {
  return web_contents()->GetUserAgentOverride().ua_string_override;
}

v8::Local<v8::Promise> WebContents::SavePage(
    const base::FilePath& full_file_path,
    const content::SavePageType& save_type) {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  gin_helper::Promise<void> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();

  if (!full_file_path.IsAbsolute()) {
    promise.RejectWithErrorMessage("Path must be absolute");
    return handle;
  }

  // SavePackage creates its download item synchronously; run it as its own
  // task for the same reason as Session::CreateInterruptedDownload().
  auto* handler = new SavePageHandler{std::move(promise)};
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(&SavePageHandler::Handle, base::Unretained(handler),
                     full_file_path, save_type, web_contents()->GetWeakPtr()));

  return handle;
}

void WebContents::OpenDevTools(gin::Arguments* args) {
  if (type_ == Type::kRemote)
    return;

  if (!enable_devtools_)
    return;

  std::optional<std::string> mode;
  bool activate = true;
  std::string title;
  if (args && args->Length() == 1) {
    gin_helper::Dictionary options;
    if (args->GetNext(&options)) {
      options.GetOptional("mode", &mode);
      options.Get("activate", &activate);
      options.Get("title", &title);
    }
  }

  // A BrowserWindow only wires up owner_window() part-way through its
  // constructor, and a window.open() child only once AddNewContents() has
  // handed it to one — in both cases after the contents (and any
  // 'web-contents-created' listener) already exist. Deciding now would depend
  // on how early openDevTools() was called, and policies that need the window
  // — the Window Controls Overlay check in ShowDevTools(), for one — would be
  // skipped. So wait for the owner: SetOwnerWindow() replays this, and
  // AddNewContents() runs it without one if the child never got a window.
  //
  // A further call while one is pending merges into it the way a further call
  // behaves once DevTools are open: the first dock mode stays, since an open
  // DevTools is not re-docked, but the later title applies and the later call
  // can still activate them.
  if (owned_by_window_ && !owner_window()) {
    if (!pending_devtools_open_) {
      pending_devtools_open_.emplace();
      pending_devtools_open_->mode = std::move(mode);
      pending_devtools_open_->activate = activate;
    } else {
      pending_devtools_open_->activate =
          pending_devtools_open_->activate || activate;
    }
    pending_devtools_open_->title = std::move(title);
    return;
  }

  ShowDevToolsNow(mode, activate, title);
}

void WebContents::ShowDevToolsNow(const std::optional<std::string>& mode,
                                  bool activate,
                                  const std::string& title) {
  if (type_ == Type::kRemote || !enable_devtools_)
    return;

  std::string state;
  if (type_ == Type::kWebView || type_ == Type::kBackgroundPage ||
      !owner_window()) {
    state = "detach";
  }
  if (mode)
    state = *mode;

  DCHECK(native_lifecycle_->inspectable_web_contents_);
  native_lifecycle_->inspectable_web_contents_->SetDockState(state);
  native_lifecycle_->inspectable_web_contents_->SetDevToolsTitle(
      base::UTF8ToUTF16(title));
  native_lifecycle_->inspectable_web_contents_->ShowDevTools(activate);
}

void WebContents::CloseDevTools() {
  if (type_ == Type::kRemote)
    return;

  // Closing before the owner arrived cancels the deferred open; there are no
  // DevTools yet for InspectableWebContents to close.
  pending_devtools_open_.reset();

  if (native_lifecycle_->inspectable_web_contents_)
    native_lifecycle_->inspectable_web_contents_->CloseDevTools();
}

bool WebContents::IsDevToolsOpened() {
  if (type_ == Type::kRemote)
    return false;

  if (!native_lifecycle_->inspectable_web_contents_)
    return false;

  return native_lifecycle_->inspectable_web_contents_->IsDevToolsViewShowing();
}

std::u16string WebContents::GetDevToolsTitle() {
  if (type_ == Type::kRemote)
    return {};

  if (!native_lifecycle_->inspectable_web_contents_)
    return {};

  return native_lifecycle_->inspectable_web_contents_->GetDevToolsTitle();
}

void WebContents::SetDevToolsTitle(const std::u16string& title) {
  // A pending open applies its title when it runs; keep that in step, or it
  // would overwrite a title set after openDevTools() was called.
  if (pending_devtools_open_)
    pending_devtools_open_->title = base::UTF16ToUTF8(title);
  if (native_lifecycle_->inspectable_web_contents_)
    native_lifecycle_->inspectable_web_contents_->SetDevToolsTitle(title);
}

bool WebContents::IsDevToolsFocused() {
  if (type_ == Type::kRemote)
    return false;

  if (!native_lifecycle_->inspectable_web_contents_)
    return false;

  return native_lifecycle_->inspectable_web_contents_->GetView()
      ->IsDevToolsViewFocused();
}

void WebContents::EnableDeviceEmulation(
    const blink::DeviceEmulationParams& params) {
  if (type_ == Type::kRemote)
    return;

  DCHECK(web_contents());
  auto* frame_host = web_contents()->GetPrimaryMainFrame();
  if (frame_host) {
    auto* widget_host_impl = static_cast<content::RenderWidgetHostImpl*>(
        frame_host->GetView()->GetRenderWidgetHost());
    if (widget_host_impl) {
      auto& frame_widget = widget_host_impl->GetAssociatedFrameWidget();
      frame_widget->EnableDeviceEmulation(
          params, blink::mojom::DeviceEmulationCacheBehavior::kClearCache);
    }
  }
}

void WebContents::DisableDeviceEmulation() {
  if (type_ == Type::kRemote)
    return;

  DCHECK(web_contents());
  auto* frame_host = web_contents()->GetPrimaryMainFrame();
  if (frame_host) {
    auto* widget_host_impl = static_cast<content::RenderWidgetHostImpl*>(
        frame_host->GetView()->GetRenderWidgetHost());
    if (widget_host_impl) {
      auto& frame_widget = widget_host_impl->GetAssociatedFrameWidget();
      frame_widget->DisableDeviceEmulation();
    }
  }
}

void WebContents::ToggleDevTools() {
  if (IsDevToolsOpened() || pending_devtools_open_)
    CloseDevTools();
  else
    OpenDevTools(nullptr);
}

void WebContents::InspectElement(int x, int y) {
  if (type_ == Type::kRemote)
    return;

  if (!enable_devtools_ || !native_lifecycle_->inspectable_web_contents_)
    return;

  // With an open pending, inspect once it runs, with the caller's options and
  // owner window, rather than opening differently now.
  if (pending_devtools_open_) {
    pending_devtools_open_->inspect_point = gfx::Point(x, y);
    return;
  }

  // Not OpenDevTools(): that may defer, and InspectElement() below needs the
  // DevTools agent to exist now or it silently does nothing.
  if (!GetDevToolsWebContents())
    ShowDevToolsNow(std::nullopt, true, std::string());
  native_lifecycle_->inspectable_web_contents_->InspectElement(x, y);
}

void WebContents::AttachDevToolsTo(
    const scoped_refptr<content::DevToolsAgentHost>& host) {
  if (pending_devtools_open_) {
    pending_devtools_open_->attach_agent_id = host->GetId();
    return;
  }
  ShowDevToolsNow(std::nullopt, true, std::string());
  native_lifecycle_->inspectable_web_contents_->AttachTo(host);
}

void WebContents::InspectSharedWorkerById(const std::string& workerId) {
  if (type_ == Type::kRemote)
    return;

  if (!enable_devtools_)
    return;

  for (const auto& agent_host : content::DevToolsAgentHost::GetOrCreateAll()) {
    if (agent_host->GetType() ==
        content::DevToolsAgentHost::kTypeSharedWorker) {
      if (agent_host->GetId() == workerId) {
        AttachDevToolsTo(agent_host);
        break;
      }
    }
  }
}

std::vector<scoped_refptr<content::DevToolsAgentHost>>
WebContents::GetAllSharedWorkers() {
  std::vector<scoped_refptr<content::DevToolsAgentHost>> shared_workers;

  if (type_ == Type::kRemote)
    return shared_workers;

  if (!enable_devtools_)
    return shared_workers;

  for (const auto& agent_host : content::DevToolsAgentHost::GetOrCreateAll()) {
    if (agent_host->GetType() ==
        content::DevToolsAgentHost::kTypeSharedWorker) {
      shared_workers.push_back(agent_host);
    }
  }
  return shared_workers;
}

void WebContents::InspectSharedWorker() {
  if (type_ == Type::kRemote)
    return;

  if (!enable_devtools_)
    return;

  for (const auto& agent_host : content::DevToolsAgentHost::GetOrCreateAll()) {
    if (agent_host->GetType() ==
        content::DevToolsAgentHost::kTypeSharedWorker) {
      AttachDevToolsTo(agent_host);
      break;
    }
  }
}

void WebContents::InspectServiceWorker() {
  if (type_ == Type::kRemote)
    return;

  if (!enable_devtools_)
    return;

  for (const auto& agent_host : content::DevToolsAgentHost::GetOrCreateAll()) {
    if (agent_host->GetType() ==
        content::DevToolsAgentHost::kTypeServiceWorker) {
      AttachDevToolsTo(agent_host);
      break;
    }
  }
}

bool WebContents::ShouldIgnoreMenuShortcutsFor(
    content::WebContents* const source) {
  const auto* source_contents = From(source);
  return source_contents && source_contents->ignore_menu_shortcuts_;
}

void WebContents::SetIgnoreMenuShortcuts(const bool ignore) {
  ignore_menu_shortcuts_ = ignore;
}

void WebContents::SetAudioMuted(bool muted) {
  web_contents()->SetAudioMuted(muted);
}

bool WebContents::IsAudioMuted() {
  return web_contents()->IsAudioMuted();
}

bool WebContents::IsCurrentlyAudible() {
  return web_contents()->IsCurrentlyAudible();
}

#if BUILDFLAG(ENABLE_PRINTING)
namespace {

void OnGetDeviceNameToUse(base::WeakPtr<content::WebContents> web_contents,
                          base::DictValue print_settings,
                          printing::CompletionCallback print_callback,
                          // <error, device_name>
                          std::pair<std::string, std::u16string> info) {
  // The content::WebContents might be already deleted at this point, and the
  // PrintViewManagerElectron class does not do null check.
  if (!web_contents) {
    if (print_callback)
      std::move(print_callback).Run(false, "failed");
    return;
  }

  if (!info.first.empty()) {
    if (print_callback)
      std::move(print_callback).Run(false, info.first);
    return;
  }

  // Use user-passed deviceName, otherwise default printer.
  print_settings.Set(printing::kSettingDeviceName, info.second);
  if (!print_settings.FindInt(printing::kSettingDpiHorizontal)) {
    gfx::Size dpi = GetDefaultPrinterDPI(info.second);
    print_settings.Set(printing::kSettingDpiHorizontal, dpi.width());
    print_settings.Set(printing::kSettingDpiVertical, dpi.height());
  }

  auto make_media_size = [](int height_microns, int width_microns) {
    return base::DictValue()
        .Set(printing::kSettingMediaSizeHeightMicrons, height_microns)
        .Set(printing::kSettingMediaSizeWidthMicrons, width_microns)
        .Set(printing::kSettingsImageableAreaLeftMicrons, 0)
        .Set(printing::kSettingsImageableAreaTopMicrons, height_microns)
        .Set(printing::kSettingsImageableAreaRightMicrons, width_microns)
        .Set(printing::kSettingsImageableAreaBottomMicrons, 0)
        .Set(printing::kSettingMediaSizeIsDefault, true);
  };

  if (!print_settings.Find(printing::kSettingMediaSize)) {
    const bool use_default_size =
        print_settings.FindBool(kUseDefaultPrinterPageSize).value_or(false);
    std::optional<gfx::Size> paper_size;
    if (use_default_size)
      paper_size = GetPrinterDefaultPaperSize(base::UTF16ToUTF8(info.second));

    print_settings.Set(
        printing::kSettingMediaSize,
        paper_size ? make_media_size(paper_size->height(), paper_size->width())
                   : make_media_size(297000, 210000));
  }

  content::RenderFrameHost* rfh = GetRenderFrameHostToUse(web_contents.get());
  if (!rfh)
    return;

  auto* print_view_manager = PrintViewManagerElectron::FromWebContents(
      content::WebContents::FromRenderFrameHost(rfh));
  if (!print_view_manager)
    return;

  print_view_manager->PrintNow(rfh, std::move(print_settings),
                               std::move(print_callback));
}

}  // namespace

void WebContents::Print(gin::Arguments* const args) {
  v8::Isolate* const isolate = args->isolate();
  auto options = gin_helper::Dictionary::CreateEmpty(isolate);

  v8::Local<v8::Value> options_value;
  if (args->GetNext(&options_value) && !options_value->IsUndefined() &&
      (options_value->IsFunction() ||
       !gin::ConvertFromV8(isolate, options_value, &options))) {
    args->ThrowTypeError(
        "webContents.print(): Invalid print settings specified.");
    return;
  }

  // `const {pageSize, usePrinterDefaultPageSize} = options`: a throwing
  // getter throws out of print() before anything happens.
  std::optional<base::DictValue> media_size;
  v8::Local<v8::Context> context = isolate->GetCurrentContext();
  v8::Local<v8::Value> page_size;
  v8::Local<v8::Value> use_default;
  if (!options.GetHandle()
           ->Get(context, gin::StringToV8(isolate, "pageSize"))
           .ToLocal(&page_size) ||
      !options.GetHandle()
           ->Get(context, gin::StringToV8(isolate, kUseDefaultPrinterPageSize))
           .ToLocal(&use_default)) {
    return;
  }
  if (!page_size->IsUndefined()) {
    if (!use_default->IsUndefined()) {
      gin_helper::ErrorThrower(isolate).ThrowError(
          "usePrinterDefaultPageSize cannot be combined with pageSize");
      return;
    }
    media_size = MediaSizeFromPageSize(isolate, page_size);
    if (!media_size)
      return;
  }

  printing::CompletionCallback callback;
  v8::Local<v8::Value> callback_value;
  if (args->GetNext(&callback_value) && callback_value->BooleanValue(isolate) &&
      !gin::ConvertFromV8(isolate, callback_value, &callback)) {
    args->ThrowTypeError(
        "webContents.print(): Invalid optional callback provided.");
    return;
  }

  base::DictValue settings;
  if (!media_size && options.IsEmptyObject()) {
    content::RenderFrameHost* rfh = GetRenderFrameHostToUse(web_contents());
    if (!rfh)
      return;

    auto* print_view_manager = PrintViewManagerElectron::FromWebContents(
        content::WebContents::FromRenderFrameHost(rfh));
    if (!print_view_manager)
      return;

    print_view_manager->PrintNow(rfh, std::move(settings), std::move(callback));
    return;
  }

  // Set optional silent printing.
  settings.Set(kSilent, options.ValueOrDefault(kSilent, false));

  settings.Set(printing::kSettingShouldPrintBackgrounds,
               options.ValueOrDefault(
                   kPrintBackground,
                   options.ValueOrDefault(
                       printing::kSettingShouldPrintBackgrounds, false)));

  // Set custom margin settings
  auto margins = gin_helper::Dictionary::CreateEmpty(isolate);
  if (options.Get(kMargins, &margins)) {
    printing::mojom::MarginType margin_type =
        printing::mojom::MarginType::kDefaultMargins;
    margins.Get(kMarginType, &margin_type);
    settings.Set(printing::kSettingMarginsType, static_cast<int>(margin_type));

    if (margin_type == printing::mojom::MarginType::kCustomMargins) {
      settings.Set(
          printing::kSettingMarginsCustom,
          base::DictValue{}
              .Set(printing::kSettingMarginTop,
                   margins.ValueOrDefault(printing::kSettingMarginTop, 0))
              .Set(printing::kSettingMarginBottom,
                   margins.ValueOrDefault(printing::kSettingMarginBottom, 0))
              .Set(printing::kSettingMarginLeft,
                   margins.ValueOrDefault(printing::kSettingMarginLeft, 0))
              .Set(printing::kSettingMarginRight,
                   margins.ValueOrDefault(printing::kSettingMarginRight, 0)));
    }
  } else {
    settings.Set(
        printing::kSettingMarginsType,
        static_cast<int>(printing::mojom::MarginType::kDefaultMargins));
  }

  // Set whether to print color or greyscale
  settings.Set(
      printing::kSettingColor,
      static_cast<int>(options.ValueOrDefault(printing::kSettingColor, true)
                           ? printing::mojom::ColorModel::kColor
                           : printing::mojom::ColorModel::kGray));

  // Is the orientation landscape or portrait.
  settings.Set(printing::kSettingLandscape,
               options.ValueOrDefault(printing::kSettingLandscape, false));

  // We set the default to the system's default printer and only update
  // if at the Chromium level if the user overrides.
  // Printer device name as opened by the OS.
  const auto device_name =
      options.ValueOrDefault(printing::kSettingDeviceName, std::u16string{});

  settings.Set(printing::kSettingScaleFactor,
               options.ValueOrDefault(printing::kSettingScaleFactor, 100));

  settings.Set(printing::kSettingPagesPerSheet,
               options.ValueOrDefault(printing::kSettingPagesPerSheet, 1));

  // True if the user wants to print with collate.
  settings.Set(printing::kSettingCollate,
               options.ValueOrDefault(printing::kSettingCollate, true));

  // True if the user wants to print using the printer's default page size.
  settings.Set(kUseDefaultPrinterPageSize,
               options.ValueOrDefault(kUseDefaultPrinterPageSize, false));

  // The number of individual copies to print
  settings.Set(printing::kSettingCopies,
               options.ValueOrDefault(printing::kSettingCopies, 1));
  // Strings to be printed as headers and footers if requested by the user.
  const auto header = options.ValueOrDefault(kHeader, std::string{});
  const auto footer = options.ValueOrDefault(kFooter, std::string{});

  if (!(header.empty() && footer.empty())) {
    settings.Set(printing::kSettingHeaderFooterEnabled, true);

    settings.Set(printing::kSettingHeaderFooterTitle, header);
    settings.Set(printing::kSettingHeaderFooterURL, footer);
  } else {
    settings.Set(printing::kSettingHeaderFooterEnabled, false);
  }

  // We don't want to allow the user to enable these settings
  // but we need to set them or a CHECK is hit.
  settings.Set(printing::kSettingPrinterType,
               static_cast<int>(printing::mojom::PrinterType::kLocal));
  settings.Set(printing::kSettingShouldPrintSelectionOnly, false);
  settings.Set(printing::kSettingRasterizePdf, false);

  // Set custom page ranges to print
  std::vector<gin_helper::Dictionary> page_ranges;
  if (options.Get(kPageRanges, &page_ranges)) {
    base::ListValue page_range_list;
    for (auto& range : page_ranges) {
      int from, to;
      if (range.Get(kFrom, &from) && range.Get(kTo, &to)) {
        base::DictValue range_dict;
        // Chromium uses 1-based page ranges, so increment each by 1.
        range_dict.Set(printing::kSettingPageRangeFrom, from + 1);
        range_dict.Set(printing::kSettingPageRangeTo, to + 1);
        page_range_list.Append(std::move(range_dict));
      } else {
        continue;
      }
    }
    if (!page_range_list.empty())
      settings.Set(printing::kSettingPageRange, std::move(page_range_list));
  }

  // Duplex type user wants to use.
  const auto duplex_mode = options.ValueOrDefault(
      kDuplexMode,
      options.ValueOrDefault(printing::kSettingDuplexMode,
                             printing::mojom::DuplexMode::kUnknownDuplexMode));
  settings.Set(printing::kSettingDuplexMode, static_cast<int>(duplex_mode));

  // Set custom media size if passed. If none is passed, the media size
  // will be set in OnGetDeviceNameToUse based on the printer's default
  // settings where applicable.
  if (media_size) {
    settings.Set(printing::kSettingMediaSize, std::move(*media_size));
  } else if (base::DictValue dict; options.Get(kMediaSize, &dict)) {
    settings.Set(printing::kSettingMediaSize, std::move(dict));
  }

  // Set custom dots per inch (dpi)
  if (gin_helper::Dictionary dpi; options.Get(kDpi, &dpi)) {
    // `webContents.print()` exposes `dpi: { horizontal, vertical }` in JS.
    // Keep backward compatibility with internal key names as a fallback.
    settings.Set(printing::kSettingDpiHorizontal,
                 dpi.ValueOrDefault(
                     kDpiHorizontal,
                     dpi.ValueOrDefault(printing::kSettingDpiHorizontal, 72)));
    settings.Set(printing::kSettingDpiVertical,
                 dpi.ValueOrDefault(
                     kDpiVertical,
                     dpi.ValueOrDefault(printing::kSettingDpiVertical, 72)));
  }

  print_task_runner_->PostTaskAndReplyWithResult(
      FROM_HERE, base::BindOnce(&GetDeviceNameToUse, device_name),
      base::BindOnce(&OnGetDeviceNameToUse, web_contents()->GetWeakPtr(),
                     std::move(settings), std::move(callback)));
}

// static: a destroyed WebContents rejects rather than throws.
v8::Local<v8::Promise> WebContents::PrintToPDF(gin::Arguments* args) {
  v8::Isolate* isolate = args->isolate();
  v8::Local<v8::Object> holder;
  WebContents* self = nullptr;
  if (!args->GetHolder(&holder) ||
      gin_helper::Destroyable::IsDestroyed(holder) ||
      !gin::ConvertFromV8(isolate, holder, &self) || !self ||
      !self->web_contents()) {
    gin_helper::Promise<v8::Local<v8::Value>> promise(isolate);
    v8::Local<v8::Promise> handle = promise.GetHandle();
    promise.Reject(v8::Exception::TypeError(
        gin::StringToV8(isolate, "Object has been destroyed")));
    return handle;
  }
  v8::Local<v8::Value> options;
  args->GetNext(&options);
  return electron::PrintToPDF(
      isolate,
      self->web_contents()->GetPrimaryMainFrame()->GetFrameTreeNodeId().value(),
      base::BindRepeating(
          [](WebContents* self) -> content::RenderFrameHost* {
            if (!self || !self->web_contents())
              return nullptr;
            return GetRenderFrameHostToUse(self->web_contents());
          },
          self->WeakRef()),
      {"Object has been destroyed", /*type_error=*/true}, options);
}

// static: does not need the WebContents, destroyed or not.
v8::Local<v8::Promise> WebContents::GetPrintersAsync(v8::Isolate* isolate) {
  return GetPrinterListAsync(isolate);
}
#else
void WebContents::Print(gin::Arguments* args) {
  LOG(ERROR) << "Error: Printing feature is disabled.";
}

// static
v8::Local<v8::Promise> WebContents::PrintToPDF(gin::Arguments* args) {
  gin_helper::Promise<v8::Local<v8::Value>> promise(args->isolate());
  v8::Local<v8::Promise> handle = promise.GetHandle();
  promise.RejectWithErrorMessage("Printing feature is disabled");
  return handle;
}

// static
v8::Local<v8::Promise> WebContents::GetPrintersAsync(v8::Isolate* isolate) {
  LOG(ERROR) << "Error: Printing feature is disabled.";
  return gin_helper::Promise<std::vector<int>>::ResolvedPromise(isolate, {});
}
#endif

void WebContents::AddWorkSpace(v8::Isolate* const isolate,
                               const base::FilePath& path) {
  if (path.empty()) {
    gin_helper::ErrorThrower{isolate}.ThrowError("path cannot be empty");
    return;
  }
  DevToolsAddFileSystem(std::string(), path);
}

void WebContents::RemoveWorkSpace(v8::Isolate* const isolate,
                                  const base::FilePath& path) {
  if (path.empty()) {
    gin_helper::ErrorThrower{isolate}.ThrowError("path cannot be empty");
    return;
  }
  DevToolsRemoveFileSystem(path);
}

void WebContents::Undo() {
  web_contents()->Undo();
}

void WebContents::Redo() {
  web_contents()->Redo();
}

void WebContents::Cut() {
  web_contents()->Cut();
}

void WebContents::Copy() {
  web_contents()->Copy();
}

void WebContents::CenterSelection() {
  web_contents()->CenterSelection();
}

void WebContents::Paste() {
  web_contents()->Paste();
}

void WebContents::PasteAndMatchStyle() {
  web_contents()->PasteAndMatchStyle();
}

void WebContents::Delete() {
  web_contents()->Delete();
}

void WebContents::SelectAll() {
  web_contents()->SelectAll();
}

void WebContents::Unselect() {
  web_contents()->CollapseSelection();
}

void WebContents::ScrollToTopOfDocument() {
  web_contents()->ScrollToTopOfDocument();
}

void WebContents::ScrollToBottomOfDocument() {
  web_contents()->ScrollToBottomOfDocument();
}

void WebContents::AdjustSelectionByCharacterOffset(gin::Arguments* args) {
  int start_adjust = 0;
  int end_adjust = 0;

  gin_helper::Dictionary dict;
  if (args->GetNext(&dict)) {
    dict.Get("start", &start_adjust);
    dict.Get("end", &end_adjust);
  }

  // The selection menu is a Chrome-specific piece of UI.
  // TODO(codebytere): maybe surface as an event in the future?
  web_contents()->AdjustSelectionByCharacterOffset(
      start_adjust, end_adjust, false /* show_selection_menu */);
}

void WebContents::Replace(const std::u16string& word) {
  web_contents()->Replace(word);
}

void WebContents::ReplaceMisspelling(const std::u16string& word) {
  web_contents()->ReplaceMisspelling(word);
}

uint32_t WebContents::FindInPage(gin::Arguments* const args) {
  std::u16string search_text;
  if (!args->GetNext(&search_text) || search_text.empty()) {
    args->ThrowTypeError("Must provide a non-empty search content");
    return 0;
  }

  gin_helper::Dictionary dict;
  auto options = blink::mojom::FindOptions::New();
  if (args->GetNext(&dict)) {
    dict.Get("forward", &options->forward);
    dict.Get("matchCase", &options->match_case);
    dict.Get("findNext", &options->new_session);
  }

  // The request id is allocated by content's FindRequestManager and delivered
  // synchronously through the callback before Find() returns.
  uint32_t request_id = 0;
  web_contents()->Find(search_text, std::move(options), /*skip_delay=*/false,
                       [&request_id](int id) { request_id = id; });
  return request_id;
}

void WebContents::StopFindInPage(content::StopFindAction action) {
  web_contents()->StopFinding(action);
}

void WebContents::ShowDefinitionForSelection() {
#if BUILDFLAG(IS_MAC)
  auto* const view = web_contents()->GetRenderWidgetHostView();
  if (view)
    view->ShowDefinitionForSelection();
#endif
}

void WebContents::CopyImageAt(int x, int y) {
  auto* const host = web_contents()->GetPrimaryMainFrame();
  if (host)
    host->CopyImageAt(x, y);
}

void WebContents::Focus() {
  // Focusing on WebContents does not automatically focus the window on macOS
  // and Linux, do it manually to match the behavior on Windows.
#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
  if (owner_window())
    owner_window()->Focus(true);
#endif

  // WebView uses WebContentsViewChildFrame, which doesn't have a Focus impl
  // and triggers a fatal NOTREACHED.
  if (is_guest())
    return;

  web_contents()->Focus();
}

#if !BUILDFLAG(IS_MAC)
bool WebContents::IsFocused() const {
  auto* view = web_contents()->GetRenderWidgetHostView();
  if (!view)
    return false;

  if (type() != Type::kBackgroundPage) {
    auto* window = web_contents()->GetNativeView()->GetToplevelWindow();
    if (window && !window->IsVisible())
      return false;
  }

  return view->HasFocus();
}
#endif

void WebContents::SendInputEvent(v8::Isolate* isolate,
                                 v8::Local<v8::Value> input_event) {
  content::RenderWidgetHostView* view =
      web_contents()->GetRenderWidgetHostView();
  if (!view)
    return;

  content::RenderWidgetHost* rwh = view->GetRenderWidgetHost();
  // Input is held back until the first frame after a navigation arrives;
  // an explicitly sent event should not be dropped on that account.
  input::InputRouter* input_router =
      content::RenderWidgetHostImpl::From(rwh)->input_router();
  if (!input_router->IsActive())
    input_router->MakeActive();
  blink::WebInputEvent::Type type =
      gin::GetWebInputEventType(isolate, input_event);
  if (blink::WebInputEvent::IsMouseEventType(type)) {
    blink::WebMouseEvent mouse_event;
    if (gin::ConvertFromV8(isolate, input_event, &mouse_event)) {
      if (IsOffScreen()) {
        GetOffScreenRenderWidgetHostView()->SendMouseEvent(mouse_event);
      } else {
        rwh->ForwardMouseEvent(mouse_event);
      }
      return;
    }
  } else if (blink::WebInputEvent::IsKeyboardEventType(type)) {
    input::NativeWebKeyboardEvent keyboard_event(
        blink::WebKeyboardEvent::Type::kRawKeyDown,
        blink::WebInputEvent::Modifiers::kNoModifiers, ui::EventTimeForNow());
    if (gin::ConvertFromV8(isolate, input_event, &keyboard_event)) {
      // For backwards compatibility, convert `kKeyDown` to `kRawKeyDown`.
      if (keyboard_event.GetType() == blink::WebKeyboardEvent::Type::kKeyDown)
        keyboard_event.SetType(blink::WebKeyboardEvent::Type::kRawKeyDown);
      rwh->ForwardKeyboardEvent(keyboard_event);
      return;
    }
  } else if (type == blink::WebInputEvent::Type::kMouseWheel) {
    blink::WebMouseWheelEvent mouse_wheel_event;
    if (gin::ConvertFromV8(isolate, input_event, &mouse_wheel_event)) {
      if (IsOffScreen()) {
        GetOffScreenRenderWidgetHostView()->SendMouseWheelEvent(
            mouse_wheel_event);
      } else {
        // Chromium expects phase info in wheel events (and applies a
        // DCHECK to verify it). See: https://crbug.com/756524.
        mouse_wheel_event.phase = blink::WebMouseWheelEvent::kPhaseBegan;
        mouse_wheel_event.dispatch_type =
            blink::WebInputEvent::DispatchType::kBlocking;
        rwh->ForwardWheelEvent(mouse_wheel_event);

        // Send a synthetic wheel event with phaseEnded to finish scrolling.
        mouse_wheel_event.has_synthetic_phase = true;
        mouse_wheel_event.delta_x = 0;
        mouse_wheel_event.delta_y = 0;
        mouse_wheel_event.phase = blink::WebMouseWheelEvent::kPhaseEnded;
        mouse_wheel_event.dispatch_type =
            blink::WebInputEvent::DispatchType::kEventNonBlocking;
        rwh->ForwardWheelEvent(mouse_wheel_event);
      }
      return;
    }
  }

  isolate->ThrowException(
      v8::Exception::Error(gin::StringToV8(isolate, "Invalid event object")));
}

void WebContents::BeginFrameSubscription(gin::Arguments* args) {
  bool only_dirty = false;
  FrameSubscriber::FrameCaptureCallback callback;

  if (args->Length() > 1) {
    if (!args->GetNext(&only_dirty)) {
      args->ThrowError();
      return;
    }
  }
  if (!args->GetNext(&callback)) {
    args->ThrowError();
    return;
  }

  native_lifecycle_->frame_subscriber_ =
      std::make_unique<FrameSubscriber>(web_contents(), callback, only_dirty);
}

void WebContents::EndFrameSubscription() {
  native_lifecycle_->frame_subscriber_.reset();
}

void WebContents::StartDrag(v8::Isolate* const isolate,
                            const gin_helper::Dictionary& item) {
  base::FilePath file;
  std::vector<base::FilePath> files;
  if (!item.Get("files", &files) && item.Get("file", &file)) {
    files.push_back(file);
  }

  v8::Local<v8::Value> icon_value;
  if (!item.Get("icon", &icon_value)) {
    gin_helper::ErrorThrower{isolate}.ThrowError(
        "'icon' parameter is required");
    return;
  }

  NativeImage* icon = nullptr;
  if (!NativeImage::TryConvertNativeImage(isolate, icon_value, &icon) ||
      icon->image().IsEmpty()) {
    return;
  }

  // Start dragging.
  if (!files.empty()) {
    base::CurrentThread::ScopedAllowApplicationTasksInNativeNestedLoop allow;
    DragFileItems(files, icon->image(), web_contents()->GetNativeView());
  } else {
    gin_helper::ErrorThrower{isolate}.ThrowError(
        "Must specify either 'file' or 'files' option");
  }
}

v8::Local<v8::Promise> WebContents::CapturePage(gin::Arguments* args) {
  gin_helper::Promise<gfx::Image> promise(args->isolate());
  v8::Local<v8::Promise> handle = promise.GetHandle();

  gfx::Rect rect;
  args->GetNext(&rect);

  bool stay_hidden = false;
  bool stay_awake = false;
  if (args && args->Length() == 2) {
    gin_helper::Dictionary options;
    if (args->GetNext(&options)) {
      options.Get("stayHidden", &stay_hidden);
      options.Get("stayAwake", &stay_awake);
    }
  }

  auto* const view = web_contents()->GetRenderWidgetHostView();
  if (!view || view->GetViewBounds().size().IsEmpty()) {
    promise.Resolve(gfx::Image());
    return handle;
  }

  if (!view->IsSurfaceAvailableForCopy()) {
    promise.RejectWithErrorMessage(
        "Current display surface not available for capture");
    return handle;
  }

  auto capture_handle = web_contents()->IncrementCapturerCount(
      rect.size(), stay_hidden, stay_awake, /*is_activity=*/true);

  // Capture full page if user doesn't specify a |rect|.
  const gfx::Size view_size =
      rect.IsEmpty() ? view->GetViewBounds().size() : rect.size();

  // Capture at the view's own scale factor. Offscreen views render at
  // |offscreen.deviceScaleFactor|, not the display's, and it may be below 1.
  const float scale_factor = view->GetDeviceScaleFactor();
  const gfx::Size bitmap_size = gfx::ScaleToCeiledSize(view_size, scale_factor);

  view->CopyFromSurface(
      gfx::Rect(rect.origin(), view_size), bitmap_size, base::TimeDelta(),
      base::BindOnce(&OnCapturePageDone, std::move(promise),
                     std::move(capture_handle), scale_factor));
  return handle;
}

bool WebContents::IsBeingCaptured() {
  return web_contents()->IsBeingCaptured();
}

void WebContents::OnCursorChanged(const ui::Cursor& cursor) {
  if (cursor.type() == ui::mojom::CursorType::kCustom) {
    Emit("cursor-changed", CursorTypeToString(cursor.type()),
         gfx::Image::CreateFrom1xBitmap(cursor.custom_bitmap()),
         cursor.image_scale_factor(),
         gfx::Size(cursor.custom_bitmap().width(),
                   cursor.custom_bitmap().height()),
         cursor.custom_hotspot());
  } else {
    Emit("cursor-changed", CursorTypeToString(cursor.type()));
  }
}

void WebContents::AttachToIframe(content::WebContents* embedder_web_contents,
                                 std::string embedder_frame_token) {
  auto token = base::Token::FromString(embedder_frame_token);
  if (!token)
    return;
  auto unguessable_token =
      base::UnguessableToken::Deserialize(token->high(), token->low());
  if (!unguessable_token)
    return;
  auto frame_token = blink::LocalFrameToken(unguessable_token.value());

  if (!native_lifecycle_->guest_delegate_)
    return;

  // For guest view based on OOPIF, the WebContents is released by the embedder
  // frame.
  native_lifecycle_->externally_owned_ = true;
  keep_alive_ = this;
  native_lifecycle_->guest_delegate_->AttachToIframe(embedder_web_contents,
                                                     frame_token);
}

bool WebContents::IsOffScreen() const {
  return type_ == Type::kOffScreen;
}

void WebContents::OnPaint(const gfx::Rect& dirty_rect,
                          const SkBitmap& bitmap,
                          const OffscreenSharedTexture& tex) {
  v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope handle_scope(isolate);

  gin_helper::internal::Event* event =
      gin_helper::internal::Event::New(isolate);
  v8::Local<v8::Object> event_object =
      event->GetWrapper(isolate).ToLocalChecked();
  gin_helper::Dictionary dict(isolate, event_object);

  if (offscreen_use_shared_texture_) {
    dict.Set("texture", tex);
  }

  auto* const view = web_contents()->GetRenderWidgetHostView();
  const float scale_factor = view ? view->GetDeviceScaleFactor() : 1.0f;
  EmitWithoutEvent(
      "paint", event_object, dirty_rect,
      gfx::Image(gfx::ImageSkia::CreateFromBitmap(bitmap, scale_factor)));
}

void WebContents::StartPainting() {
  auto* osr_wcv = GetOffScreenWebContentsView();
  if (osr_wcv)
    osr_wcv->SetPainting(true);
}

void WebContents::StopPainting() {
  auto* osr_wcv = GetOffScreenWebContentsView();
  if (osr_wcv)
    osr_wcv->SetPainting(false);
}

bool WebContents::IsPainting() const {
  auto* osr_wcv = GetOffScreenWebContentsView();
  return osr_wcv && osr_wcv->IsPainting();
}

void WebContents::SetFrameRate(int frame_rate) {
  auto* osr_wcv = GetOffScreenWebContentsView();
  if (osr_wcv)
    osr_wcv->SetFrameRate(frame_rate);
}

int WebContents::GetFrameRate() const {
  auto* osr_wcv = GetOffScreenWebContentsView();
  return osr_wcv ? osr_wcv->GetFrameRate() : 0;
}

void WebContents::Invalidate() {
  if (IsOffScreen()) {
    auto* osr_rwhv = GetOffScreenRenderWidgetHostView();
    if (osr_rwhv)
      osr_rwhv->Invalidate();
  } else {
    auto* const window = owner_window();
    if (window)
      window->Invalidate();
  }
}

gfx::Size WebContents::GetSizeForNewRenderView(content::WebContents* wc) {
  if (IsOffScreen() && wc == web_contents()) {
    auto* relay = NativeWindowRelay::FromWebContents(web_contents());
    if (relay) {
      auto* owner_window = relay->GetNativeWindow();
      return owner_window ? owner_window->GetSize() : gfx::Size();
    }
  }

  return {};
}

WebContentsZoomController* WebContents::GetZoomController() const {
  return WebContentsZoomController::FromWebContents(web_contents());
}

void WebContents::SetZoomLevel(double level) {
  GetZoomController()->SetZoomLevel(level);
}

double WebContents::GetZoomLevel() const {
  return GetZoomController()->GetZoomLevel();
}

void WebContents::SetZoomFactor(gin_helper::ErrorThrower thrower,
                                double factor) {
  if (factor < std::numeric_limits<double>::epsilon()) {
    thrower.ThrowError("'zoomFactor' must be a double greater than 0.0");
    return;
  }

  auto level = blink::ZoomFactorToZoomLevel(factor);
  SetZoomLevel(level);
}

double WebContents::GetZoomFactor() const {
  auto level = GetZoomLevel();
  return blink::ZoomLevelToZoomFactor(level);
}

void WebContents::SetZoomMode(gin_helper::ErrorThrower thrower,
                              const std::string& mode) {
  auto zoom_mode = ParseZoomMode(mode);
  if (!zoom_mode) {
    thrower.ThrowError(
        "'zoomMode' must be 'default', 'isolated', 'manual', or 'disabled'");
    return;
  }

  // When set via the Electron JS API, persist isolated/manual modes across
  // navigations. The extensions API calls SetZoomMode on the controller
  // directly and won't set this flag, preserving Chromium's default behavior.
  GetZoomController()->SetPersistZoomMode(
      *zoom_mode == WebContentsZoomController::ZOOM_MODE_ISOLATED ||
      *zoom_mode == WebContentsZoomController::ZOOM_MODE_MANUAL);
  GetZoomController()->SetZoomMode(*zoom_mode);
}

std::string WebContents::GetZoomMode() const {
  switch (GetZoomController()->zoom_mode()) {
    case WebContentsZoomController::ZOOM_MODE_ISOLATED:
      return "isolated";
    case WebContentsZoomController::ZOOM_MODE_MANUAL:
      return "manual";
    case WebContentsZoomController::ZOOM_MODE_DISABLED:
      return "disabled";
    default:
      return "default";
  }
}

void WebContents::SetTemporaryZoomLevel(double level) {
  GetZoomController()->SetTemporaryZoomLevel(level);
}

v8::Local<v8::Value> WebContents::GetLastWebPreferences(
    v8::Isolate* isolate) const {
  auto* web_preferences = WebContentsPreferences::From(web_contents());
  if (!web_preferences)
    return v8::Null(isolate);
  return gin::ConvertToV8(isolate, *web_preferences->last_preference());
}

v8::Local<v8::Value> WebContents::GetOwnerBrowserWindow(
    v8::Isolate* isolate) const {
  if (owner_window())
    return BrowserWindow::From(isolate, owner_window());
  else
    return v8::Null(isolate);
}

v8::Local<v8::Value> WebContents::Session(v8::Isolate* isolate) {
  v8::Local<v8::Object> wrapper;
  if (!session_->GetWrapper(isolate).ToLocal(&wrapper)) {
    return v8::Null(isolate);
  }
  return v8::Local<v8::Value>::New(isolate, wrapper);
}

WebContents* WebContents::embedder() const {
  WebContents* embedder = embedder_.Get();
  return embedder && !embedder->IsDestroyed() && embedder->web_contents()
             ? embedder
             : nullptr;
}

content::WebContents* WebContents::HostWebContents() const {
  WebContents* embedder = this->embedder();
  return embedder ? embedder->web_contents() : nullptr;
}

void WebContents::SetEmbedder(const WebContents* embedder) {
  if (embedder && !embedder->IsDestroyed() && embedder->web_contents()) {
    NativeWindow* owner_window = nullptr;
    auto* relay = NativeWindowRelay::FromWebContents(embedder->web_contents());
    if (relay) {
      owner_window = relay->GetNativeWindow();
    }
    if (owner_window)
      SetOwnerWindow(owner_window);

    if (web_contents()->GetRenderWidgetHostView()) {
      web_contents()->WasHidden();
      web_contents()->WasShown();
    }
  }
}

void WebContents::SetDevToolsWebContents(const WebContents* devtools) {
  if (native_lifecycle_->inspectable_web_contents_)
    native_lifecycle_->inspectable_web_contents_->SetDevToolsWebContents(
        devtools->web_contents());
}

v8::Local<v8::Value> WebContents::DevToolsWebContents(v8::Isolate* isolate) {
  if (devtools_web_contents_.IsEmpty())
    return v8::Null(isolate);
  else
    return devtools_web_contents_.Get(isolate);
}

v8::Local<v8::Value> WebContents::Debugger(v8::Isolate* isolate) {
  if (!debugger_) {
    debugger_ = electron::api::Debugger::Create(isolate, web_contents());
  }

  v8::Local<v8::Object> wrapper;
  if (!debugger_->GetWrapper(isolate).ToLocal(&wrapper)) {
    return v8::Null(isolate);
  }
  return v8::Local<v8::Value>::New(isolate, wrapper);
}

content::RenderFrameHost* WebContents::MainFrame() {
  return web_contents()->GetPrimaryMainFrame();
}

content::RenderFrameHost* WebContents::Opener() {
  return web_contents()->GetOpener();
}

content::RenderFrameHost* WebContents::FocusedFrame() {
  return web_contents()->GetFocusedFrame();
}

void WebContents::NotifyUserActivation() {
  content::RenderFrameHost* frame = web_contents()->GetPrimaryMainFrame();
  if (frame && frame->IsRenderFrameLive())
    frame->NotifyUserActivation(
        blink::mojom::UserActivationNotificationType::kInteraction);
}

void WebContents::SetImageAnimationPolicy(const std::string& new_policy) {
  auto* web_preferences = WebContentsPreferences::From(web_contents());
  web_preferences->SetImageAnimationPolicy(new_policy);
  web_contents()->OnWebPreferencesChanged();
}

void WebContents::SetBackgroundColor(std::optional<SkColor> maybe_color) {
  SkColor color = maybe_color.value_or((is_guest() && guest_transparent_) ||
                                               type_ == Type::kBrowserView
                                           ? SK_ColorTRANSPARENT
                                           : SK_ColorWHITE);
  bool is_opaque = SkColorGetA(color) == SK_AlphaOPAQUE;
  web_contents()->SetPageBaseBackgroundColor(color);

  content::RenderFrameHost* rfh = web_contents()->GetPrimaryMainFrame();
  if (!rfh)
    return;

  content::RenderWidgetHostView* rwhv = rfh->GetView();
  if (rwhv) {
    // RenderWidgetHostView doesn't allow setting an alpha that's not 0 or
    // 255.
    rwhv->SetBackgroundColor(is_opaque ? color : SK_ColorTRANSPARENT);
    static_cast<content::RenderWidgetHostViewBase*>(rwhv)
        ->SetContentBackgroundColor(color);
  }
}

void WebContents::PDFReadyToPrint() {
  Emit("-pdf-ready-to-print");
}

bool WebContents::OnMouseEvent(const blink::WebMouseEvent& event) {
  // |true| means that the event should be prevented.
  return Emit("before-mouse-event", event);
}

void WebContents::OnInputEvent(const content::RenderWidgetHost& rfh,
                               const blink::WebInputEvent& event,
                               input::InputEventSource source) {
  Emit("input-event", event);
}

void WebContents::RunJavaScriptDialog(content::WebContents* web_contents,
                                      content::RenderFrameHost* rfh,
                                      content::JavaScriptDialogType dialog_type,
                                      const std::u16string& message_text,
                                      const std::u16string& default_prompt_text,
                                      DialogClosedCallback callback,
                                      bool* did_suppress_message) {
  CHECK_EQ(web_contents, this->web_contents());

  auto* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope scope(isolate);
  auto info = gin::DataObjectBuilder(isolate)
                  .Set("frame", rfh)
                  .Set("dialogType", dialog_type)
                  .Set("messageText", message_text)
                  .Set("defaultPromptText", default_prompt_text)
                  .Build();

  EmitWithoutEvent("-run-dialog", info,
                   ResyncFocusAfterDialog(std::move(callback)));
}

void WebContents::RunBeforeUnloadDialog(content::WebContents* web_contents,
                                        content::RenderFrameHost* rfh,
                                        bool is_reload,
                                        DialogClosedCallback callback) {
  bool default_prevented = Emit("will-prevent-unload");

  if (pending_unload_url_.has_value() && !default_prevented) {
    GURL url = std::exchange(pending_unload_url_, std::nullopt).value();
    EmitDidFailLoad(net::ERR_ABORTED, net::ErrorToShortString(net::ERR_ABORTED),
                    url, true);
  }

  ResyncFocusAfterDialog(std::move(callback))
      .Run(default_prevented, std::u16string());
}

// While a JavaScript dialog or beforeunload handler blocks the renderer,
// RenderWidgetHostViewAura ignores focus gains, so a native dialog that hands
// activation back to the window before its result is delivered leaves the
// view focused in aura but blurred in Blink, and typed characters are dropped
// until the window is deactivated again. Replay the focus after the result
// has unblocked the renderer.
content::JavaScriptDialogManager::DialogClosedCallback
WebContents::ResyncFocusAfterDialog(DialogClosedCallback callback) {
#if defined(USE_AURA)
  return std::move(callback).Then(
      base::BindOnce(&WebContents::ResyncViewFocus, WeakRef()));
#else
  return callback;
#endif
}

#if defined(USE_AURA)
void WebContents::ResyncViewFocus() {
  if (is_guest() || !web_contents())
    return;
  auto* rwhv = web_contents()->GetRenderWidgetHostView();
  if (!rwhv || !rwhv->HasFocus())
    return;
  auto* host =
      static_cast<content::RenderWidgetHostImpl*>(rwhv->GetRenderWidgetHost());
  if (!host || host->is_focused())
    return;
  if (auto* client = aura::client::GetFocusClient(rwhv->GetNativeView())) {
    client->FocusWindow(nullptr);
    rwhv->Focus();
  }
}
#endif

void WebContents::CancelDialogs(content::WebContents* web_contents,
                                bool reset_state) {
  auto* isolate = JavascriptEnvironment::GetIsolate();
  v8::HandleScope scope(isolate);
  EmitWithoutEvent(
      "-cancel-dialogs",
      gin::DataObjectBuilder(isolate).Set("resetState", reset_state).Build());
}

v8::Local<v8::Promise> WebContents::GetProcessMemoryInfo(gin::Arguments* args) {
  v8::Isolate* isolate = args->isolate();
  gin_helper::Promise<gin_helper::Dictionary> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();

  // With a renderer process id, report that process, provided it hosts a frame
  // of this WebContents; otherwise the primary main frame's process.
  content::RenderProcessHost* process = nullptr;
  int32_t process_id = 0;
  if (args->GetNext(&process_id)) {
    web_contents()->GetPrimaryMainFrame()->ForEachRenderFrameHost(
        [&](content::RenderFrameHost* rfh) {
          if (!process && rfh->GetProcess()->GetDeprecatedID() == process_id)
            process = rfh->GetProcess();
        });
  } else if (auto* frame_host = web_contents()->GetPrimaryMainFrame()) {
    process = frame_host->GetProcess();
  }
  if (!process || !process->GetProcess().IsValid()) {
    promise.RejectWithErrorMessage("Failed to create memory dump");
    return handle;
  }

  auto pid = process->GetProcess().Pid();
  memory_instrumentation::MemoryInstrumentation::GetInstance()
      ->RequestGlobalDumpForPid(
          pid, std::vector<std::string>(),
          base::BindOnce(&ElectronBindings::DidReceiveMemoryDump,
                         std::move(promise), pid));
  return handle;
}

v8::Local<v8::Promise> WebContents::TakeHeapSnapshot(
    v8::Isolate* isolate,
    const base::FilePath& file_path) {
  gin_helper::Promise<void> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();

  ScopedAllowBlockingForElectron allow_blocking;
  uint32_t flags = base::File::FLAG_CREATE_ALWAYS | base::File::FLAG_WRITE;
  // The snapshot file is passed to an untrusted process.
  flags = base::File::AddFlagsForPassingToUntrustedProcess(flags);
  base::File file(file_path, flags);
  if (!file.IsValid()) {
    promise.RejectWithErrorMessage(
        "Failed to take heap snapshot with invalid file path " +
#if BUILDFLAG(IS_WIN)
        base::WideToUTF8(file_path.value()));
#else
        file_path.value());
#endif
    return handle;
  }

  auto* frame_host = web_contents()->GetPrimaryMainFrame();
  if (!frame_host) {
    promise.RejectWithErrorMessage(
        "Failed to take heap snapshot with invalid webContents main frame");
    return handle;
  }

  if (!frame_host->IsRenderFrameLive()) {
    promise.RejectWithErrorMessage(
        "Failed to take heap snapshot with nonexistent render frame");
    return handle;
  }

  // This dance with `base::Owned` is to ensure that the interface stays alive
  // until the callback is called. Otherwise it would be closed at the end of
  // this function.
  auto electron_renderer =
      std::make_unique<mojo::Remote<mojom::ElectronRenderer>>();
  frame_host->GetRemoteInterfaces()->GetInterface(
      electron_renderer->BindNewPipeAndPassReceiver());
  auto* raw_ptr = electron_renderer.get();
  (*raw_ptr)->TakeHeapSnapshot(
      mojo::PlatformHandle(base::ScopedPlatformFile(file.TakePlatformFile())),
      base::BindOnce(
          [](mojo::Remote<mojom::ElectronRenderer>* ep,
             gin_helper::Promise<void> promise, bool success) {
            if (success) {
              promise.Resolve();
            } else {
              promise.RejectWithErrorMessage("Failed to take heap snapshot");
            }
          },
          base::Owned(std::move(electron_renderer)), std::move(promise)));
  return handle;
}

void WebContents::Send(gin::Arguments* args) {
  SendImpl(false, args);
}

void WebContents::PostMessage(v8::Isolate* isolate,
                              const std::string& channel,
                              v8::Local<v8::Value> message,
                              std::optional<v8::Local<v8::Value>> transfer) {
  content::RenderFrameHost* const rfh = web_contents()->GetPrimaryMainFrame();
  WebFrameMain* const frame = rfh ? WebFrameMain::From(isolate, rfh) : nullptr;
  if (!frame) {
    gin_helper::ErrorThrower(isolate).ThrowTypeError(
        "webContents has no main frame to post to");
    return;
  }
  frame->PostMessage(isolate, channel, message, transfer);
}

void WebContents::SendInternal(gin::Arguments* args) {
  SendImpl(true, args);
}

void WebContents::SendImpl(bool internal, gin::Arguments* args) {
  v8::Isolate* isolate = args->isolate();
  std::string channel;
  electron::SerializedValue message;
  if (!ReadIPCSendArguments(args, "webContents", &channel, &message))
    return;
  content::RenderFrameHost* const rfh = web_contents()->GetPrimaryMainFrame();
  WebFrameMain* const frame = rfh ? WebFrameMain::From(isolate, rfh) : nullptr;
  if (!frame) {
    gin_helper::ErrorThrower(isolate).ThrowTypeError(
        "webContents has no main frame to send to");
    return;
  }
  frame->DeliverMessage(isolate, internal, "webContents", channel,
                        std::move(message));
}

mojom::ElectronFrame* WebContents::MainFrameRenderer(
    v8::Isolate* isolate,
    gin_helper::PromiseBase& promise) {
  content::RenderFrameHost* rfh = web_contents()->GetPrimaryMainFrame();
  WebFrameMain* frame = rfh ? WebFrameMain::From(isolate, rfh) : nullptr;
  mojom::ElectronFrame* api = frame ? frame->GetFrameApi() : nullptr;
  if (!api) {
    promise.RejectWithErrorMessage(
        "Render frame was disposed before WebFrameMain could be accessed");
  }
  return api;
}

namespace {

// A renderer acknowledgement that resolves |promise|, or rejects it if the
// frame goes away before replying.
base::OnceClosure AckCallback(gin_helper::Promise<void> promise) {
  auto [on_reply, on_drop] = base::SplitOnceCallback(base::BindOnce(
      [](gin_helper::Promise<void> promise, bool replied) {
        if (replied)
          promise.Resolve();
        else
          promise.RejectWithErrorMessage(WebFrameMain::kFrameDisposedError);
      },
      std::move(promise)));
  return mojo::WrapCallbackWithDropHandler(
      base::BindOnce(std::move(on_reply), true),
      base::BindOnce(std::move(on_drop), false));
}

}  // namespace

v8::Local<v8::Promise> WebContents::ExecuteJavaScriptInRenderer(
    v8::Isolate* isolate,
    int world_id,
    const std::vector<gin_helper::Dictionary>& sources,
    bool has_user_gesture) {
  gin_helper::Promise<v8::Local<v8::Value>> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();

  std::vector<mojom::ScriptSourcePtr> script_sources;
  script_sources.reserve(sources.size());
  for (const auto& source : sources) {
    auto script = mojom::ScriptSource::New();
    if (!source.Get("code", &script->code)) {
      promise.RejectWithErrorMessage("Invalid 'code'");
      return handle;
    }
    source.Get("url", &script->url);
    script_sources.push_back(std::move(script));
  }

  if (auto* renderer = MainFrameRenderer(isolate, promise)) {
    if (has_user_gesture) {
      // Activate the frame in the browser before the script runs, as
      // RenderFrameHostImpl::ExecuteJavaScriptForTests() does. The renderer
      // reports the activation too, but on the frame's channel-associated
      // interfaces, so a request the script makes on its own Mojo pipe (such
      // as FileSystemFileHandle.createWritable()) can reach the browser first
      // and be refused for lacking user activation.
      static_cast<content::RenderFrameHostImpl*>(
          web_contents()->GetPrimaryMainFrame())
          ->UpdateUserActivationState(
              blink::mojom::UserActivationUpdateType::kNotifyActivation,
              blink::mojom::UserActivationNotificationType::kWebScriptExec);
    }
    renderer->ExecuteJavaScript(
        world_id, std::move(script_sources), has_user_gesture,
        WebFrameMain::BindPromiseToReply(std::move(promise)));
  }
  return handle;
}

v8::Local<v8::Promise> WebContents::InsertCSS(gin::Arguments* args,
                                              const std::string& css) {
  v8::Isolate* isolate = args->isolate();
  gin_helper::Promise<std::u16string> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();
  std::string css_origin;
  gin_helper::Dictionary options;
  if (args->GetNext(&options))
    options.Get("cssOrigin", &css_origin);
  mojom::ElectronFrame* renderer = MainFrameRenderer(isolate, promise);
  if (!renderer)
    return handle;
  auto [on_reply, on_drop] = base::SplitOnceCallback(base::BindOnce(
      [](gin_helper::Promise<std::u16string> promise, bool replied,
         const std::u16string& key) {
        if (replied)
          promise.Resolve(key);
        else
          promise.RejectWithErrorMessage(WebFrameMain::kFrameDisposedError);
      },
      std::move(promise)));
  renderer->InsertCSS(
      css, css_origin,
      mojo::WrapCallbackWithDropHandler(
          base::BindOnce(std::move(on_reply), true),
          base::BindOnce(std::move(on_drop), false, std::u16string())));
  return handle;
}

v8::Local<v8::Promise> WebContents::RemoveInsertedCSS(
    v8::Isolate* isolate,
    const std::u16string& key) {
  gin_helper::Promise<void> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();
  if (auto* renderer = MainFrameRenderer(isolate, promise))
    renderer->RemoveInsertedCSS(key, AckCallback(std::move(promise)));
  return handle;
}

v8::Local<v8::Promise> WebContents::InsertText(v8::Isolate* isolate,
                                               const std::string& text) {
  gin_helper::Promise<void> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();
  if (auto* renderer = MainFrameRenderer(isolate, promise))
    renderer->InsertText(text, AckCallback(std::move(promise)));
  return handle;
}

v8::Local<v8::Promise> WebContents::SetVisualZoomLevelLimits(
    v8::Isolate* isolate,
    double min_level,
    double max_level) {
  gin_helper::Promise<void> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();
  if (!std::isfinite(min_level) || !std::isfinite(max_level) ||
      min_level <= 0 || max_level < min_level) {
    promise.RejectWithErrorMessage(
        "'minimumLevel' and 'maximumLevel' must be positive numbers with "
        "minimumLevel <= maximumLevel");
    return handle;
  }

  // Persist the limits in WebPreferences so later navigations and new render
  // views keep them, and give them to the embedder too: a guest's pinch-zoom
  // is handled by the embedder's root compositor.
  if (auto* prefs = WebContentsPreferences::From(web_contents())) {
    prefs->SetVisualZoomLevelLimits(min_level, max_level);
    web_contents()->OnWebPreferencesChanged();
  }
  if (embedder_) {
    if (auto* embedder_prefs =
            WebContentsPreferences::From(embedder_->web_contents())) {
      embedder_prefs->SetVisualZoomLevelLimits(min_level, max_level);
      embedder_->web_contents()->OnWebPreferencesChanged();
    }
  }

  if (auto* renderer = MainFrameRenderer(isolate, promise)) {
    renderer->SetVisualZoomLevelLimits(min_level, max_level,
                                       AckCallback(std::move(promise)));
  }
  return handle;
}

void WebContents::UpdatePreferredSize(content::WebContents* web_contents,
                                      const gfx::Size& pref_size) {
  Emit("preferred-size-changed", pref_size);
}

bool WebContents::CanOverscrollContent() {
  return false;
}

std::unique_ptr<content::EyeDropper> WebContents::OpenEyeDropper(
    content::RenderFrameHost* frame,
    content::EyeDropperListener* listener) {
  return ShowEyeDropper(frame, listener);
}

void WebContents::RunFileChooser(
    content::RenderFrameHost* render_frame_host,
    scoped_refptr<content::FileSelectListener> listener,
    const blink::mojom::FileChooserParams& params) {
  FileSelectHelper::RunFileChooser(render_frame_host, std::move(listener),
                                   params);
}

void WebContents::EnumerateDirectory(
    content::WebContents* web_contents,
    scoped_refptr<content::FileSelectListener> listener,
    const base::FilePath& path) {
  FileSelectHelper::EnumerateDirectory(web_contents, std::move(listener), path);
}

bool WebContents::IsFullscreenForTabOrPending(
    const content::WebContents* source) {
  if (!owner_window())
    return is_html_fullscreen();

  const bool in_transition = owner_window()->is_transitioning_fullscreen();
  bool is_html_transition = owner_window()->fullscreen_transition_type() ==
                            NativeWindow::FullScreenTransitionType::kHTML;

  return is_html_fullscreen() || (in_transition && is_html_transition);
}

content::FullscreenState WebContents::GetFullscreenState(
    const content::WebContents* source) const {
  // `const_cast` here because EAM does not have const getters
  return native_lifecycle_->exclusive_access_manager_->fullscreen_controller()
      ->GetFullscreenState(source);
}

bool WebContents::TakeFocus(content::WebContents* source, bool reverse) {
  if (source && source->GetOutermostWebContents() == source) {
    // If this is the outermost web contents and the user has tabbed or
    // shift + tabbed through all the elements, reset the focus back to
    // the first or last element so that it doesn't stay in the body.
    source->FocusThroughTabTraversal(reverse);
    return true;
  }

  return false;
}

blink::mojom::DisplayMode WebContents::GetDisplayMode(
    const content::WebContents* source) {
  if (source && source == web_contents() &&
      source->GetPictureInPictureOptions().has_value()) {
    return blink::mojom::DisplayMode::kPictureInPicture;
  }
  return content::WebContentsDelegate::GetDisplayMode(source);
}

content::PictureInPictureResult WebContents::EnterPictureInPicture(
    content::WebContents* web_contents) {
  return PictureInPictureWindowManager::GetInstance()
      ->EnterVideoPictureInPicture(web_contents);
}

void WebContents::ExitPictureInPicture() {
  PictureInPictureWindowManager::GetInstance()->ExitPictureInPicture();
}

bool WebContents::ShouldFocusPageAfterCrash(content::WebContents* source) {
  // WebView uses WebContentsViewChildFrame, which doesn't have a Focus impl
  // and triggers a fatal NOTREACHED.
  if (is_guest())
    return false;
  return true;
}

void WebContents::DevToolsSaveToFile(const std::string& url,
                                     const std::string& content,
                                     bool save_as,
                                     bool is_base64) {
  const base::FilePath* path = nullptr;

  if (!save_as)
    path = base::FindOrNull(saved_files_, url);

  if (path == nullptr) {
    file_dialog::DialogSettings settings;
    settings.parent_window = owner_window();
    settings.force_detached = offscreen_;
    settings.title = url;
    settings.default_path = base::FilePath::FromUTF8Unsafe(url);
    // On Linux a cancelled dialog yields an empty path rather than nullopt.
    if (auto new_path = file_dialog::ShowSaveDialogSync(settings);
        new_path && !new_path->empty()) {
      // A fresh pick (e.g. "Save as") replaces any path stored for |url|.
      auto [iter, _] = saved_files_.insert_or_assign(url, std::move(*new_path));
      path = &iter->second;
    }
  }

  if (path == nullptr) {
    native_lifecycle_->inspectable_web_contents_->CallClientFunction(
        "DevToolsAPI", "canceledSaveURL", base::Value{url});
    return;
  }

  // Notify DevTools.
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "savedURL", base::Value{url},
      base::Value{path->AsUTF8Unsafe()});
  file_task_runner_->PostTask(
      FROM_HERE, base::BindOnce(&WriteToFile, *path, content, is_base64));
}

void WebContents::DevToolsAppendToFile(const std::string& url,
                                       const std::string& content) {
  auto it = saved_files_.find(url);
  if (it == saved_files_.end())
    return;

  // Notify DevTools.
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "appendedToURL", base::Value(url));
  file_task_runner_->PostTask(
      FROM_HERE, base::BindOnce(&AppendToFile, it->second, content));
}

void WebContents::DevToolsRequestFileSystems() {
  const std::string empty_str;
  content::WebContents* const dtwc = GetDevToolsWebContents();
  const base::DictValue& added_paths = GetAddedFileSystems(dtwc);

  auto filesystems = base::ListValue::with_capacity(added_paths.size());
  for (const auto path_and_type : added_paths) {
    const auto& [path, type_val] = path_and_type;
    const auto& type = type_val.is_string() ? type_val.GetString() : empty_str;
    const std::string file_system_id =
        RegisterFileSystem(dtwc, base::FilePath::FromUTF8Unsafe(path));
    filesystems.Append(CreateFileSystemValue(
        CreateFileSystemStruct(dtwc, file_system_id, path, type)));
  }

  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "fileSystemsLoaded", base::Value{std::move(filesystems)});
}

void WebContents::DevToolsAddFileSystem(
    const std::string& type,
    const base::FilePath& file_system_path) {
  base::FilePath path = file_system_path;
  if (path.empty()) {
    std::vector<base::FilePath> paths;
    file_dialog::DialogSettings settings;
    settings.parent_window = owner_window();
    settings.force_detached = offscreen_;
    settings.properties = file_dialog::OPEN_DIALOG_OPEN_DIRECTORY;
    if (!file_dialog::ShowOpenDialogSync(settings, &paths))
      return;

    path = paths[0];
  }

  std::string file_system_id =
      RegisterFileSystem(GetDevToolsWebContents(), path);
  if (IsDevToolsFileSystemAdded(GetDevToolsWebContents(), path.AsUTF8Unsafe()))
    return;

  FileSystem file_system = CreateFileSystemStruct(
      GetDevToolsWebContents(), file_system_id, path.AsUTF8Unsafe(), type);
  base::DictValue file_system_value = CreateFileSystemValue(file_system);

  auto* pref_service = GetPrefService(GetDevToolsWebContents());
  ScopedDictPrefUpdate update(pref_service, prefs::kDevToolsFileSystemPaths);
  update->Set(path.AsUTF8Unsafe(), type);
  std::string error = "";  // No error
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "fileSystemAdded", base::Value(error),
      base::Value(std::move(file_system_value)));
}

void WebContents::DevToolsRemoveFileSystem(
    const base::FilePath& file_system_path) {
  if (!native_lifecycle_->inspectable_web_contents_)
    return;

  std::string path = file_system_path.AsUTF8Unsafe();
  storage::IsolatedContext::GetInstance()->RevokeFileSystemByPath(
      file_system_path);

  auto* pref_service = GetPrefService(GetDevToolsWebContents());
  ScopedDictPrefUpdate update(pref_service, prefs::kDevToolsFileSystemPaths);
  update->Remove(path);

  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "fileSystemRemoved", base::Value(path));
}

void WebContents::DevToolsIndexPath(
    int request_id,
    const std::string& file_system_path,
    const std::string& excluded_folders_message) {
  if (!IsDevToolsFileSystemAdded(GetDevToolsWebContents(), file_system_path)) {
    OnDevToolsIndexingDone(request_id, file_system_path);
    return;
  }

  auto& indexing_job = devtools_indexing_jobs_[request_id];
  if (indexing_job)
    return;

  std::vector<std::string> excluded_folders;
  std::optional<base::Value> parsed_excluded_folders = base::JSONReader::Read(
      excluded_folders_message, base::JSON_PARSE_CHROMIUM_EXTENSIONS);
  if (parsed_excluded_folders && parsed_excluded_folders->is_list()) {
    for (const base::Value& folder_path : parsed_excluded_folders->GetList()) {
      if (folder_path.is_string())
        excluded_folders.push_back(folder_path.GetString());
    }
  }

  auto native_lifecycle = native_lifecycle_->GetWeakPtr();
  indexing_job = devtools_file_system_indexer_->IndexPath(
      file_system_path, excluded_folders,
      base::BindRepeating(&NativeLifecycle::OnDevToolsIndexingWorkCalculated,
                          native_lifecycle, request_id, file_system_path),
      base::BindRepeating(&NativeLifecycle::OnDevToolsIndexingWorked,
                          native_lifecycle, request_id, file_system_path),
      base::BindRepeating(&NativeLifecycle::OnDevToolsIndexingDone,
                          native_lifecycle, request_id, file_system_path));
}

void WebContents::DevToolsStopIndexing(int request_id) {
  auto it = devtools_indexing_jobs_.find(request_id);
  if (it == devtools_indexing_jobs_.end())
    return;
  it->second->Stop();
  devtools_indexing_jobs_.erase(it);
}

void WebContents::DevToolsOpenInNewTab(const std::string& url) {
  Emit("devtools-open-url", url);
}

void WebContents::DevToolsOpenSearchResultsInNewTab(const std::string& query) {
  Emit("devtools-search-query", query);
}

void WebContents::DevToolsSearchInPath(int request_id,
                                       const std::string& file_system_path,
                                       const std::string& query) {
  if (!IsDevToolsFileSystemAdded(GetDevToolsWebContents(), file_system_path)) {
    OnDevToolsSearchCompleted(request_id, file_system_path,
                              std::vector<std::string>());
    return;
  }
  devtools_file_system_indexer_->SearchInPath(
      file_system_path, query,
      base::BindRepeating(&NativeLifecycle::OnDevToolsSearchCompleted,
                          native_lifecycle_->GetWeakPtr(), request_id,
                          file_system_path));
}

void WebContents::DevToolsSetEyeDropperActive(bool active) {
  auto* web_contents = GetWebContents();
  if (!web_contents)
    return;

  if (active) {
    native_lifecycle_->eye_dropper_ = std::make_unique<DevToolsEyeDropper>(
        web_contents,
        base::BindRepeating(&WebContents::ColorPickedInEyeDropper, WeakRef()));
  } else {
    native_lifecycle_->eye_dropper_.reset();
  }
}

void WebContents::ColorPickedInEyeDropper(int r, int g, int b, int a) {
  base::DictValue color;
  color.Set("r", r);
  color.Set("g", g);
  color.Set("b", b);
  color.Set("a", a);
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "eyeDropperPickedColor", base::Value(std::move(color)));
}

#if defined(TOOLKIT_VIEWS) && !BUILDFLAG(IS_MAC)
ui::ImageModel WebContents::GetDevToolsWindowIcon() {
  return owner_window() ? owner_window()->GetWindowAppIcon() : ui::ImageModel{};
}
#endif

#if BUILDFLAG(IS_LINUX)
void WebContents::GetDevToolsWindowWMClass(std::string* name,
                                           std::string* class_name) {
  *class_name = Browser::Get()->GetName();
  *name = base::ToLowerASCII(*class_name);
}
#endif

void WebContents::OnDevToolsIndexingWorkCalculated(
    int request_id,
    const std::string& file_system_path,
    int total_work) {
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "indexingTotalWorkCalculated", base::Value(request_id),
      base::Value(file_system_path), base::Value(total_work));
}

void WebContents::OnDevToolsIndexingWorked(int request_id,
                                           const std::string& file_system_path,
                                           int worked) {
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "indexingWorked", base::Value(request_id),
      base::Value(file_system_path), base::Value(worked));
}

void WebContents::OnDevToolsIndexingDone(int request_id,
                                         const std::string& file_system_path) {
  devtools_indexing_jobs_.erase(request_id);
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "indexingDone", base::Value(request_id),
      base::Value(file_system_path));
}

void WebContents::OnDevToolsSearchCompleted(
    int request_id,
    const std::string& file_system_path,
    const std::vector<std::string>& file_paths) {
  base::ListValue file_paths_value;
  for (const auto& file_path : file_paths)
    file_paths_value.Append(file_path);
  native_lifecycle_->inspectable_web_contents_->CallClientFunction(
      "DevToolsAPI", "searchCompleted", base::Value(request_id),
      base::Value(file_system_path), base::Value(std::move(file_paths_value)));
}

void WebContents::SetHtmlApiFullscreen(bool enter_fullscreen) {
  // Window is already in fullscreen mode, save the state.
  if (enter_fullscreen && (owner_window()->IsFullscreen() ||
                           owner_window()->IsSimpleFullScreen())) {
    native_fullscreen_ = true;
    UpdateHtmlApiFullscreen(true);
    return;
  }

  // Exit html fullscreen state but not window's fullscreen mode.
  if (!enter_fullscreen && native_fullscreen_) {
    UpdateHtmlApiFullscreen(false);
    return;
  }

  // Set fullscreen on window if allowed.
  auto* web_preferences = WebContentsPreferences::From(GetWebContents());
  bool html_fullscreenable =
      web_preferences
          ? !web_preferences->ShouldDisableHtmlFullscreenWindowResize()
          : true;

  if (html_fullscreenable)
    native_lifecycle_->owner_window_->SetFullScreen(enter_fullscreen);

  UpdateHtmlApiFullscreen(enter_fullscreen);
  native_fullscreen_ = false;
}

void WebContents::UpdateHtmlApiFullscreen(bool fullscreen) {
  if (fullscreen == is_html_fullscreen())
    return;

  html_fullscreen_ = fullscreen;

  // Notify renderer of the html fullscreen change.
  web_contents()
      ->GetRenderViewHost()
      ->GetWidget()
      ->SynchronizeVisualProperties();

  // The embedder WebContents is separated from the frame tree of webview, so
  // we must manually sync their fullscreen states.
  if (auto* embedder = this->embedder())
    embedder->SetHtmlApiFullscreen(fullscreen);

  if (fullscreen) {
    Emit("enter-html-full-screen");
    native_lifecycle_->owner_window_->NotifyWindowEnterHtmlFullScreen();
  } else {
    Emit("leave-html-full-screen");
    native_lifecycle_->owner_window_->NotifyWindowLeaveHtmlFullScreen();
  }

  // Make sure all child webviews quit html fullscreen.
  if (!fullscreen && !is_guest()) {
    auto* manager = WebViewManager::GetWebViewManager(web_contents());
    manager->ForEachGuest(web_contents(), [&](content::WebContents* guest) {
      WebContents* api_web_contents = WebContents::From(guest);
      api_web_contents->SetHtmlApiFullscreen(false);
      return false;
    });
  }
}

// static
void WebContents::FillObjectTemplate(v8::Isolate* isolate,
                                     v8::Local<v8::ObjectTemplate> templ) {
  gin::InvokerOptions options;
  options.holder_is_first_argument = true;
  options.holder_type = GetClassName();
  templ->Set(
      gin::StringToSymbol(isolate, "isDestroyed"),
      gin::CreateFunctionTemplate(
          isolate, base::BindRepeating(&gin_helper::Destroyable::IsDestroyed),
          options));
  // We use gin_helper::ObjectTemplateBuilder instead of
  // gin::ObjectTemplateBuilder here to handle the fact that WebContents is
  // destroyable.
  gin_helper::ObjectTemplateBuilder(isolate, templ)
      .SetMethod<&WebContents::Destroy>("destroy")
      .SetMethod<&WebContents::Close>("close")
      .SetMethod<&WebContents::GetBackgroundThrottling>(
          "getBackgroundThrottling")
      .SetMethod<&WebContents::SetBackgroundThrottling>(
          "setBackgroundThrottling")
      .SetProperty<&WebContents::GetBackgroundThrottling,
                   &WebContents::SetBackgroundThrottling>(
          "backgroundThrottling")
      .SetMethod<&WebContents::GetColorScheme>("getColorScheme")
      .SetMethod<&WebContents::SetColorScheme>("setColorScheme")
      .SetMethod<&WebContents::GetProcessID>("getProcessId")
      .SetMethod<&WebContents::GetOSProcessID>("getOSProcessId")
      .SetMethod<&WebContents::Clone>("clone")
      .SetMethod<&WebContents::SetConsoleMessageObserved>(
          "_setConsoleMessageObserved")
      .SetMethod<&WebContents::LoadURL>("loadURL")
      .SetMethod<&WebContents::Reload>("reload")
      .SetMethod<&WebContents::ReloadIgnoringCache>("reloadIgnoringCache")
      .SetMethod<&WebContents::DownloadURL>("downloadURL")
      .SetMethod<&WebContents::GetURL>("getURL")
      .SetMethod<&WebContents::GetTitle>("getTitle")
      .SetMethod<&WebContents::IsLoading>("isLoading")
      .SetMethod<&WebContents::IsLoadingMainFrame>("isLoadingMainFrame")
      .SetMethod<&WebContents::IsWaitingForResponse>("isWaitingForResponse")
      .SetMethod<&WebContents::Stop>("stop")
      .SetMethod<&WebContents::CanGoBack>("_canGoBack")
      .SetMethod<&WebContents::GoBack>("_goBack")
      .SetMethod<&WebContents::CanGoForward>("_canGoForward")
      .SetMethod<&WebContents::GoForward>("_goForward")
      .SetMethod<&WebContents::CanGoToOffset>("_canGoToOffset")
      .SetMethod<&WebContents::GoToOffset>("_goToOffset")
      .SetMethod<&WebContents::GoToIndex>("_goToIndex")
      .SetMethod<&WebContents::GetActiveIndex>("_getActiveIndex")
      .SetMethod<&WebContents::GetNavigationEntryAtIndex>(
          "_getNavigationEntryAtIndex")
      .SetMethod<&WebContents::GetHistoryLength>("_historyLength")
      .SetMethod<&WebContents::RemoveNavigationEntryAtIndex>(
          "_removeNavigationEntryAtIndex")
      .SetMethod<&WebContents::GetHistory>("_getHistory")
      .SetMethod<&WebContents::ClearHistory>("_clearHistory")
      .SetMethod<&WebContents::RestoreHistory>("_restoreHistory")
      .SetMethod<&WebContents::IsCrashed>("isCrashed")
      .SetMethod<&WebContents::ForcefullyCrashRenderer>(
          "forcefullyCrashRenderer")
      .SetMethod<&WebContents::SetUserAgent>("setUserAgent")
      .SetMethod<&WebContents::GetUserAgent>("getUserAgent")
      .SetProperty<&WebContents::GetUserAgent, &WebContents::SetUserAgent>(
          "userAgent")
      .SetMethod<&WebContents::SavePage>("savePage")
      .SetMethod<&WebContents::OpenDevTools>("openDevTools")
      .SetMethod<&WebContents::CloseDevTools>("closeDevTools")
      .SetMethod<&WebContents::IsDevToolsOpened>("isDevToolsOpened")
      .SetMethod<&WebContents::IsDevToolsFocused>("isDevToolsFocused")
      .SetMethod<&WebContents::GetDevToolsTitle>("getDevToolsTitle")
      .SetMethod<&WebContents::SetDevToolsTitle>("setDevToolsTitle")
      .SetMethod<&WebContents::EnableDeviceEmulation>("enableDeviceEmulation")
      .SetMethod<&WebContents::DisableDeviceEmulation>("disableDeviceEmulation")
      .SetMethod<&WebContents::ToggleDevTools>("toggleDevTools")
      .SetMethod<&WebContents::InspectElement>("inspectElement")
      .SetMethod<&WebContents::SetIgnoreMenuShortcuts>("setIgnoreMenuShortcuts")
      .SetMethod<&WebContents::SetAudioMuted>("setAudioMuted")
      .SetMethod<&WebContents::IsAudioMuted>("isAudioMuted")
      .SetProperty<&WebContents::IsAudioMuted, &WebContents::SetAudioMuted>(
          "audioMuted")
      .SetMethod<&WebContents::IsCurrentlyAudible>("isCurrentlyAudible")
      .SetMethod<&WebContents::SetCaretBrowsingEnabled>(
          "setCaretBrowsingEnabled")
      .SetMethod<&WebContents::IsCaretBrowsingEnabled>("isCaretBrowsingEnabled")
      .SetProperty<&WebContents::IsCaretBrowsingEnabled,
                   &WebContents::SetCaretBrowsingEnabled>(
          "caretBrowsingEnabled")
      .SetMethod<&WebContents::Undo>("undo")
      .SetMethod<&WebContents::Redo>("redo")
      .SetMethod<&WebContents::Cut>("cut")
      .SetMethod<&WebContents::Copy>("copy")
      .SetMethod<&WebContents::CenterSelection>("centerSelection")
      .SetMethod<&WebContents::Paste>("paste")
      .SetMethod<&WebContents::PasteAndMatchStyle>("pasteAndMatchStyle")
      .SetMethod<&WebContents::Delete>("delete")
      .SetMethod<&WebContents::SelectAll>("selectAll")
      .SetMethod<&WebContents::Unselect>("unselect")
      .SetMethod<&WebContents::ScrollToTopOfDocument>("scrollToTop")
      .SetMethod<&WebContents::ScrollToBottomOfDocument>("scrollToBottom")
      .SetMethod<&WebContents::AdjustSelectionByCharacterOffset>(
          "adjustSelection")
      .SetMethod<&WebContents::Replace>("replace")
      .SetMethod<&WebContents::ReplaceMisspelling>("replaceMisspelling")
      .SetMethod<&WebContents::FindInPage>("findInPage")
      .SetMethod<&WebContents::StopFindInPage>("stopFindInPage")
      .SetMethod<&WebContents::Focus>("focus")
      .SetMethod<&WebContents::IsFocused>("isFocused")
      .SetMethod<&WebContents::SendInputEvent>("sendInputEvent")
      .SetMethod<&WebContents::BeginFrameSubscription>("beginFrameSubscription")
      .SetMethod<&WebContents::EndFrameSubscription>("endFrameSubscription")
      .SetMethod<&WebContents::StartDrag>("startDrag")
      .SetMethod<&WebContents::AttachToIframe>("attachToIframe")
      .SetMethod<&WebContents::DetachFromOuterFrame>("detachFromOuterFrame")
      .SetMethod<&WebContents::IsOffScreen>("isOffscreen")
      .SetMethod<&WebContents::StartPainting>("startPainting")
      .SetMethod<&WebContents::StopPainting>("stopPainting")
      .SetMethod<&WebContents::IsPainting>("isPainting")
      .SetMethod<&WebContents::SetFrameRate>("setFrameRate")
      .SetMethod<&WebContents::GetFrameRate>("getFrameRate")
      .SetProperty<&WebContents::GetFrameRate, &WebContents::SetFrameRate>(
          "frameRate")
      .SetMethod<&WebContents::Invalidate>("invalidate")
      .SetMethod<&WebContents::SetZoomLevel>("setZoomLevel")
      .SetMethod<&WebContents::GetZoomLevel>("getZoomLevel")
      .SetProperty<&WebContents::GetZoomLevel, &WebContents::SetZoomLevel>(
          "zoomLevel")
      .SetMethod<&WebContents::SetZoomFactor>("setZoomFactor")
      .SetMethod<&WebContents::GetZoomFactor>("getZoomFactor")
      .SetProperty<&WebContents::GetZoomFactor, &WebContents::SetZoomFactor>(
          "zoomFactor")
      .SetMethod<&WebContents::SetZoomMode>("setZoomMode")
      .SetMethod<&WebContents::GetZoomMode>("getZoomMode")
      .SetProperty<&WebContents::GetZoomMode, &WebContents::SetZoomMode>(
          "zoomMode")
      .SetMethod<&WebContents::type>("getType")
      .SetMethod<&WebContents::GetLastWebPreferences>("getLastWebPreferences")
      .SetMethod<&WebContents::GetOwnerBrowserWindow>("getOwnerBrowserWindow")
      .SetMethod<&WebContents::InspectServiceWorker>("inspectServiceWorker")
      .SetMethod<&WebContents::InspectSharedWorker>("inspectSharedWorker")
      .SetMethod<&WebContents::InspectSharedWorkerById>(
          "inspectSharedWorkerById")
      .SetMethod<&WebContents::GetAllSharedWorkers>("getAllSharedWorkers")
      .SetMethod<&WebContents::Print>("print")
      .SetMethod<&WebContents::PrintToPDF>("printToPDF")
      .SetMethod<&WebContents::GetPrintersAsync>("getPrintersAsync")
      .SetMethod<&WebContents::SetNextChildWebPreferences>(
          "_setNextChildWebPreferences")
      .SetMethod<&WebContents::AddWorkSpace>("addWorkSpace")
      .SetMethod<&WebContents::RemoveWorkSpace>("removeWorkSpace")
      .SetMethod<&WebContents::ShowDefinitionForSelection>(
          "showDefinitionForSelection")
      .SetMethod<&WebContents::CopyImageAt>("copyImageAt")
      .SetMethod<&WebContents::CapturePage>("capturePage")
      .SetMethod<&WebContents::SetEmbedder>("setEmbedder")
      .SetMethod<&WebContents::SetDevToolsWebContents>("setDevToolsWebContents")
      .SetMethod<&WebContents::IsBeingCaptured>("isBeingCaptured")
      .SetMethod<&WebContents::SetWebRTCIPHandlingPolicy>(
          "setWebRTCIPHandlingPolicy")
      .SetMethod<&WebContents::SetWebRTCUDPPortRange>("setWebRTCUDPPortRange")
      .SetMethod<&WebContents::GetMediaSourceID>("getMediaSourceId")
      .SetMethod<&WebContents::GetOrCreateDevToolsTargetId>(
          "getOrCreateDevToolsTargetId")
      .SetMethod<&WebContents::GetWebRTCIPHandlingPolicy>(
          "getWebRTCIPHandlingPolicy")
      .SetMethod<&WebContents::GetWebRTCUDPPortRange>("getWebRTCUDPPortRange")
      .SetMethod<&WebContents::TakeHeapSnapshot>("takeHeapSnapshot")
      .SetMethod<&WebContents::ExecuteJavaScriptInRenderer>(
          "_executeJavaScript")
      .SetMethod<&WebContents::InsertCSS>("insertCSS")
      .SetMethod<&WebContents::RemoveInsertedCSS>("removeInsertedCSS")
      .SetMethod<&WebContents::InsertText>("insertText")
      .SetMethod<&WebContents::SetVisualZoomLevelLimits>(
          "setVisualZoomLevelLimits")
      .SetMethod<&WebContents::SetImageAnimationPolicy>(
          "setImageAnimationPolicy")
      .SetMethod<&WebContents::GetProcessMemoryInfo>("_getProcessMemoryInfo")
      .SetProperty<&WebContents::ID>("id")
      .SetProperty<&WebContents::Session>("session")
      .SetProperty<&WebContents::HostWebContents>("hostWebContents")
      .SetProperty<&WebContents::DevToolsWebContents>("devToolsWebContents")
      .SetProperty<&WebContents::Debugger>("debugger")
      .SetProperty<&WebContents::MainFrame>("mainFrame")
      .SetProperty<&WebContents::Opener>("opener")
      .SetProperty<&WebContents::FocusedFrame>("focusedFrame")
      .SetMethod<&WebContents::Send>("send")
      .SetMethod<&WebContents::SendInternal>("_sendInternal")
      .SetMethod<&WebContents::PostMessage>("postMessage")
      .SetMethod<&WebContents::SetOwnerBaseWindow>("_setOwnerWindow")
      .Build();
}

const gin::WrapperInfo* WebContents::wrapper_info() const {
  return &kWrapperInfo;
}

const char* WebContents::GetHumanReadableName() const {
  return "Electron / WebContents";
}

void WebContents::Trace(cppgc::Visitor* visitor) const {
  gin::Wrappable<WebContents>::Trace(visitor);
  visitor->Trace(session_);
  visitor->Trace(debugger_);
  visitor->Trace(embedder_);
  visitor->Trace(devtools_web_contents_);
  visitor->Trace(pending_child_web_preferences_);
  visitor->Trace(weak_factory_);
}

cppgc::Persistent<gin::WeakCell<WebContents>> WebContents::WeakRef() {
  return gin::WrapPersistent(
      weak_factory_.GetWeakCell(JavascriptEnvironment::GetIsolate()
                                    ->GetCppHeap()
                                    ->GetAllocationHandle()));
}

ElectronBrowserContext* WebContents::GetBrowserContext() const {
  return static_cast<ElectronBrowserContext*>(
      web_contents()->GetBrowserContext());
}

// static
WebContents* WebContents::New(v8::Isolate* isolate,
                              const gin_helper::Dictionary& options) {
  auto* contents = cppgc::MakeGarbageCollected<WebContents>(
      isolate->GetCppHeap()->GetAllocationHandle(), isolate, options);
  contents->InitializeJS(isolate);
  return contents;
}

void WebContents::InitializeJS(v8::Isolate* const isolate) {
  auto weak_this = WeakRef();
  v8::HandleScope handle_scope(isolate);
  v8::Local<v8::Object> wrapper;
  if (!GetWrapper(isolate).ToLocal(&wrapper))
    return;
  // An own data property, so it stays readable after the WebContents is
  // destroyed.
  wrapper
      ->DefineOwnProperty(isolate->GetCurrentContext(),
                          gin::StringToSymbol(isolate, "id"),
                          v8::Integer::New(isolate, ID()),
                          static_cast<v8::PropertyAttribute>(
                              v8::ReadOnly | v8::DontEnum | v8::DontDelete))
      .Check();
  // 'web-contents-created' used to be emitted from inside _init: same scope.
  node::CallbackScope callback_scope{isolate, wrapper,
                                     node::async_context{0, 0}};
  {
    v8::TryCatch try_catch(isolate);
    gin_helper::CallMethod(isolate, this, "_init");
    if (try_catch.HasCaught())
      node::errors::TriggerUncaughtException(isolate, try_catch);
  }
  v8::Local<v8::Object> app;
  if (!weak_this->Get() || !App::Get()->GetWrapper(isolate).ToLocal(&app))
    return;
  v8::Local<v8::Object> event = gin_helper::internal::Event::New(isolate)
                                    ->GetWrapper(isolate)
                                    .ToLocalChecked();
  gin::Dictionary(isolate, event).Set("sender", wrapper);
  gin_helper::EmitEvent(isolate, app, "web-contents-created", event, wrapper);
}

// static
WebContents* WebContents::CreateAndTake(
    v8::Isolate* isolate,
    std::unique_ptr<content::WebContents> web_contents,
    Type type,
    bool expects_owner_window) {
  auto* contents = cppgc::MakeGarbageCollected<WebContents>(
      isolate->GetCppHeap()->GetAllocationHandle(), isolate,
      std::move(web_contents), type);
  // Before InitializeJS(), which emits 'web-contents-created'.
  contents->owned_by_window_ = expects_owner_window;
  contents->InitializeJS(isolate);
  return contents;
}

// static
WebContents* WebContents::From(content::WebContents* web_contents) {
  if (!web_contents)
    return nullptr;
  auto* data = static_cast<UserDataLink*>(
      web_contents->GetUserData(kElectronApiWebContentsKey));
  return data ? data->web_contents.Get() : nullptr;
}

// static
WebContents* WebContents::FromOrCreate(v8::Isolate* isolate,
                                       content::WebContents* web_contents) {
  // A link whose wrapper has been collected belongs to a WebContents whose
  // native teardown is already queued; do not mint a second wrapper for it.
  if (auto* data = static_cast<UserDataLink*>(
          web_contents->GetUserData(kElectronApiWebContentsKey))) {
    return data->web_contents.Get();
  }
  WebContents* api_web_contents = cppgc::MakeGarbageCollected<WebContents>(
      isolate->GetCppHeap()->GetAllocationHandle(), isolate, web_contents);
  api_web_contents->InitializeJS(isolate);
  return api_web_contents;
}

// static
WebContents* WebContents::CreateFromWebPreferences(
    v8::Isolate* isolate,
    const gin_helper::Dictionary& web_preferences) {
  // Check if webPreferences has |webContents| option.
  WebContents* web_contents = nullptr;
  if (web_preferences.GetHidden("webContents", &web_contents) && web_contents) {
    // Set webPreferences from options if using an existing webContents.
    // These preferences will be used when the webContent launches new
    // render processes.
    auto* existing_preferences =
        WebContentsPreferences::From(web_contents->web_contents());
    gin_helper::Dictionary web_preferences_dict;
    if (gin::ConvertFromV8(isolate, web_preferences.GetHandle(),
                           &web_preferences_dict)) {
      existing_preferences->SetFromDictionary(web_preferences_dict);
      web_contents->SetIgnoreMenuShortcuts(
          existing_preferences->ShouldIgnoreMenuShortcuts());
      web_contents->SetBackgroundColor(
          existing_preferences->GetBackgroundColor());

      double zoom_factor;
      if (web_preferences.Get(options::kZoomFactor, &zoom_factor)) {
        auto* zoom_controller = WebContentsZoomController::FromWebContents(
            web_contents->web_contents());
        if (zoom_controller) {
          zoom_controller->SetDefaultZoomFactor(zoom_factor);
          // Also set the current zoom level immediately, since the page
          // has already navigated by the time we wrap the webContents.
          zoom_controller->SetZoomLevel(
              blink::ZoomFactorToZoomLevel(zoom_factor));
        }
      }

      std::string zoom_mode_str;
      if (web_preferences.Get(options::kZoomMode, &zoom_mode_str)) {
        auto mode = ParseZoomMode(zoom_mode_str);
        if (mode) {
          auto* zoom_controller = WebContentsZoomController::FromWebContents(
              web_contents->web_contents());
          if (zoom_controller) {
            zoom_controller->SetPersistZoomMode(
                *mode == WebContentsZoomController::ZOOM_MODE_ISOLATED ||
                *mode == WebContentsZoomController::ZOOM_MODE_MANUAL);
            zoom_controller->SetZoomMode(*mode);
          }
        }
      }
    }
  } else {
    // Create one if not.
    web_contents = WebContents::New(isolate, web_preferences);
  }

  return web_contents;
}

// static
WebContents* WebContents::FromID(int32_t id) {
  return GetAllWebContents().Lookup(id);
}

// static
std::vector<cppgc::Persistent<WebContents>> WebContents::GetWebContentsList() {
  std::vector<cppgc::Persistent<WebContents>> list;
  for (auto iter = WebContentsMap::iterator(&GetAllWebContents());
       !iter.IsAtEnd(); iter.Advance()) {
    if (auto* contents = iter.GetCurrentValue())
      list.emplace_back(contents);
  }
  return list;
}

// static
WebContents* WebContents::GetFocusedWebContents() {
  WebContents* focused = nullptr;
  for (WebContents* contents : GetWebContentsList()) {
    if (!contents->IsFocused())
      continue;
    if (!focused)
      focused = contents;
    if (contents->type() == Type::kWebView)
      return contents;
  }
  return focused;
}

// static
void WebContents::SetDisableDraggableRegions(bool disable) {
  g_disable_draggable_regions = disable;
}

// static
gin::WrapperInfo WebContents::kWrapperInfo =
    electron::MakeWrapperInfo(electron::kElectronWebContents);

}  // namespace electron::api

namespace {

using electron::api::GetAllWebContents;
using electron::api::WebContents;
using electron::api::WebFrameMain;

void WebContentsFromID(gin::Arguments* args, int32_t id) {
  WebContents* contents = WebContents::FromID(id);
  if (contents)
    args->Return(contents);
}

void WebContentsFromFrame(gin::Arguments* args, WebFrameMain* web_frame) {
  content::RenderFrameHost* rfh = web_frame->render_frame_host();
  content::WebContents* source = content::WebContents::FromRenderFrameHost(rfh);
  WebContents* contents = WebContents::From(source);
  if (contents)
    args->Return(contents);
}

void WebContentsFromDevToolsTargetID(gin::Arguments* args,
                                     std::string target_id) {
  auto agent_host = content::DevToolsAgentHost::GetForId(target_id);
  WebContents* contents =
      agent_host ? WebContents::From(agent_host->GetWebContents()) : nullptr;
  if (contents)
    args->Return(contents);
}

v8::LocalVector<v8::Value> GetAllWebContentsAsV8(v8::Isolate* isolate) {
  v8::LocalVector<v8::Value> list(isolate);
  for (auto iter =
           electron::api::WebContentsMap::iterator(&GetAllWebContents());
       !iter.IsAtEnd(); iter.Advance()) {
    if (auto* contents = iter.GetCurrentValue()) {
      v8::Local<v8::Object> wrapper;
      if (!contents->GetWrapper(isolate).ToLocal(&wrapper))
        return v8::LocalVector<v8::Value>(isolate);
      list.push_back(wrapper);
    }
  }
  return list;
}

void Initialize(v8::Local<v8::Object> exports,
                v8::Local<v8::Value> unused,
                v8::Local<v8::Context> context,
                void* priv) {
  v8::Isolate* const isolate = electron::JavascriptEnvironment::GetIsolate();
  gin_helper::Dictionary dict{isolate, exports};
  dict.Set("WebContents", WebContents::GetConstructor(
                              isolate, context, &WebContents::kWrapperInfo));
  dict.SetMethod<&WebContentsFromID>("fromId");
  dict.SetMethod<&WebContentsFromFrame>("fromFrame");
  dict.SetMethod<&WebContentsFromDevToolsTargetID>("fromDevToolsTargetId");
  dict.SetMethod<&GetAllWebContentsAsV8>("getAllWebContents");
}

}  // namespace

NODE_LINKED_BINDING_CONTEXT_AWARE(electron_browser_web_contents, Initialize)
