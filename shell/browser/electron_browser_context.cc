// Copyright (c) 2013 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/electron_browser_context.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <utility>

#include "base/base_paths.h"
#include "base/check.h"
#include "base/command_line.h"
#include "base/containers/to_vector.h"
#include "base/files/file_path.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/strings/escape.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/common/chrome_paths.h"
#include "chrome/common/pref_names.h"
#include "components/keyed_service/content/browser_context_dependency_manager.h"
#include "components/prefs/json_pref_store.h"
#include "components/prefs/overlay_user_pref_store.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/pref_service_factory.h"
#include "components/prefs/value_map_pref_store.h"
#include "components/proxy_config/pref_proxy_config_tracker_impl.h"
#include "components/proxy_config/proxy_config_pref_names.h"
#include "content/browser/blob_storage/chrome_blob_storage_context.h"  // nogncheck
#include "content/browser/loader/reconnectable_url_loader_factory.h"  // nogncheck
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/cors_origin_pattern_setter.h"
#include "content/public/browser/desktop_capture.h"
#include "content/public/browser/host_zoom_map.h"
#include "content/public/browser/page.h"
#include "content/public/browser/preconnect_manager.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_media_capture_id.h"
#include "gin/arguments.h"
#include "media/audio/audio_device_description.h"
#include "services/network/public/cpp/features.h"
#include "services/network/public/cpp/originating_process_id.h"
#include "services/network/public/cpp/wrapper_shared_url_loader_factory.h"
#include "shell/browser/api/electron_api_desktop_capturer.h"
#include "shell/browser/browser_process_impl.h"
#include "shell/browser/cookie_change_notifier.h"
#include "shell/browser/electron_browser_client.h"
#include "shell/browser/electron_browser_main_parts.h"
#include "shell/browser/electron_download_manager_delegate.h"
#include "shell/browser/electron_permission_manager.h"
#include "shell/browser/electron_preconnect_manager_delegate.h"
#include "shell/browser/file_system_access/file_system_access_permission_context_factory.h"
#include "shell/browser/media/media_device_id_salt.h"
#include "shell/browser/net/asar/asar_url_loader_factory.h"
#include "shell/browser/net/resolve_proxy_helper.h"
#include "shell/browser/net/url_loader_factory_gate.h"
#include "shell/browser/protocol_registry.h"
#include "shell/browser/serial/serial_chooser_context.h"
#include "shell/browser/special_storage_policy.h"
#include "shell/browser/ui/inspectable_web_contents.h"
#include "shell/browser/ui/webui/accessibility_ui.h"
#include "shell/browser/web_contents_permission_helper.h"
#include "shell/browser/web_view_manager.h"
#include "shell/browser/zoom_level_delegate.h"
#include "shell/common/application_info.h"
#include "shell/common/electron_constants.h"
#include "shell/common/electron_paths.h"
#include "shell/common/gin_converters/frame_converter.h"
#include "shell/common/gin_helper/dictionary.h"
#include "shell/common/options_switches.h"
#include "shell/common/thread_restrictions.h"
#include "third_party/blink/public/common/page/page_zoom.h"
#include "third_party/blink/public/mojom/media/capture_handle_config.mojom.h"
#include "third_party/blink/public/mojom/mediastream/media_stream.mojom.h"

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
#include "extensions/browser/browser_context_keyed_service_factories.h"
#include "extensions/browser/extension_pref_store.h"
#include "extensions/browser/extension_pref_value_map_factory.h"
#include "extensions/browser/extension_prefs.h"
#include "extensions/browser/permissions_manager.h"
#include "extensions/browser/pref_names.h"
#include "extensions/common/extension_api.h"
#include "shell/browser/extensions/electron_browser_context_keyed_service_factories.h"
#include "shell/browser/extensions/electron_extension_system.h"
#include "shell/browser/extensions/electron_extension_system_factory.h"
#include "shell/browser/extensions/electron_extensions_browser_client.h"
#include "shell/common/extensions/electron_extensions_client.h"
#endif  // BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS) || \
    BUILDFLAG(ENABLE_BUILTIN_SPELLCHECKER)
#include "components/pref_registry/pref_registry_syncable.h"
#include "components/user_prefs/user_prefs.h"
#endif

#if BUILDFLAG(ENABLE_BUILTIN_SPELLCHECKER)
#include "base/i18n/icubridge/default_icu_locale.h"
#include "components/language/core/browser/language_prefs.h"
#include "components/spellcheck/browser/pref_names.h"
#include "components/spellcheck/common/spellcheck_common.h"
#endif

#if BUILDFLAG(IS_MAC)
#include "base/mac/mac_util.h"
#include "base/memory/ref_counted_delete_on_sequence.h"
#include "base/task/bind_post_task.h"
#include "content/public/browser/document_user_data.h"
#include "content/public/browser/web_contents_observer.h"
#endif

using content::BrowserThread;

namespace electron {

namespace {

// Copied from chrome/browser/media/webrtc/desktop_capture_devices_util.cc.
media::mojom::CaptureHandlePtr CreateCaptureHandle(
    content::WebContents* capturer,
    const url::Origin& capturer_origin,
    const content::DesktopMediaID& captured_id) {
  if (capturer_origin.opaque()) {
    return nullptr;
  }

  content::RenderFrameHost* const captured_rfh =
      content::RenderFrameHost::FromID(
          captured_id.web_contents_id.render_process_id,
          captured_id.web_contents_id.main_render_frame_id);
  if (!captured_rfh || !captured_rfh->IsActive()) {
    return nullptr;
  }

  content::WebContents* const captured =
      content::WebContents::FromRenderFrameHost(captured_rfh);
  if (!captured) {
    return nullptr;
  }

  const auto& captured_config =
      captured->GetPrimaryPage().GetCaptureHandleConfig();
  if (!captured_config.all_origins_permitted &&
      std::ranges::none_of(
          captured_config.permitted_origins,
          [capturer_origin](const url::Origin& permitted_origin) {
            return capturer_origin.IsSameOriginWith(permitted_origin);
          })) {
    return nullptr;
  }

  // Observing CaptureHandle when either the capturing or the captured party
  // is incognito is disallowed, except for self-capture.
  if (!capturer) {
    return nullptr;
  }
  if (capturer->GetPrimaryMainFrame() != captured->GetPrimaryMainFrame()) {
    if (capturer->GetBrowserContext()->IsOffTheRecord() ||
        captured->GetBrowserContext()->IsOffTheRecord()) {
      return nullptr;
    }
  }

  if (!captured_config.expose_origin &&
      captured_config.capture_handle.empty()) {
    return nullptr;
  }

  auto result = media::mojom::CaptureHandle::New();
  if (captured_config.expose_origin) {
    result->origin = captured->GetPrimaryMainFrame()->GetLastCommittedOrigin();
  }
  result->capture_handle = captured_config.capture_handle;

  return result;
}

// Copied from chrome/browser/media/webrtc/desktop_capture_devices_util.cc.
std::optional<int> GetZoomLevel(content::WebContents* capturer,
                                const url::Origin& capturer_origin,
                                const content::DesktopMediaID& captured_id) {
  content::RenderFrameHost* const captured_rfh =
      content::RenderFrameHost::FromID(
          captured_id.web_contents_id.render_process_id,
          captured_id.web_contents_id.main_render_frame_id);
  if (!captured_rfh || !captured_rfh->IsActive()) {
    return std::nullopt;
  }

  content::WebContents* const captured_wc =
      content::WebContents::FromRenderFrameHost(captured_rfh);
  if (!captured_wc) {
    return std::nullopt;
  }

  double zoom_level = blink::ZoomLevelToZoomFactor(
      content::HostZoomMap::GetZoomLevel(captured_wc));
  return std::round(100 * zoom_level);
}

// Copied from chrome/browser/media/webrtc/desktop_capture_devices_util.cc.
media::mojom::DisplayMediaInformationPtr
DesktopMediaIDToDisplayMediaInformation(
    content::WebContents* capturer,
    const url::Origin& capturer_origin,
    const content::DesktopMediaID& media_id) {
  media::mojom::DisplayCaptureSurfaceType display_surface =
      media::mojom::DisplayCaptureSurfaceType::MONITOR;
  bool logical_surface = true;
  media::mojom::CursorCaptureType cursor =
      media::mojom::CursorCaptureType::NEVER;
#if defined(USE_AURA)
  const bool uses_aura =
      media_id.window_id != content::DesktopMediaID::kNullId ? true : false;
#else
  const bool uses_aura = false;
#endif  // defined(USE_AURA)

  media::mojom::CaptureHandlePtr capture_handle;
  int zoom_level = 100;
  switch (media_id.type) {
    case content::DesktopMediaID::TYPE_SCREEN:
      display_surface = media::mojom::DisplayCaptureSurfaceType::MONITOR;
      cursor = uses_aura ? media::mojom::CursorCaptureType::MOTION
                         : media::mojom::CursorCaptureType::ALWAYS;
      break;
    case content::DesktopMediaID::TYPE_WINDOW:
      display_surface = media::mojom::DisplayCaptureSurfaceType::WINDOW;
      cursor = uses_aura ? media::mojom::CursorCaptureType::MOTION
                         : media::mojom::CursorCaptureType::ALWAYS;
      break;
    case content::DesktopMediaID::TYPE_WEB_CONTENTS:
      display_surface = media::mojom::DisplayCaptureSurfaceType::BROWSER;
      cursor = media::mojom::CursorCaptureType::MOTION;
      capture_handle = CreateCaptureHandle(capturer, capturer_origin, media_id);
      zoom_level =
          GetZoomLevel(capturer, capturer_origin, media_id).value_or(100);
      break;
    case content::DesktopMediaID::TYPE_NONE:
      break;
  }

  return media::mojom::DisplayMediaInformation::New(
      display_surface, logical_surface, cursor, std::move(capture_handle),
      zoom_level);
}

// Convert string to lower case and escape it.
std::string MakePartitionName(const std::string& input) {
  return base::EscapePath(base::ToLowerASCII(input));
}

[[nodiscard]] content::DesktopMediaID GetAudioDesktopMediaId(
    const std::vector<std::string>& audio_device_ids) {
  // content::MediaStreamRequest provides a vector of ids
  // to allow user preference to influence which stream is
  // returned. This is a WIP upstream, so for now just use
  // the first device in the list.
  // Xref: https://chromium-review.googlesource.com/c/chromium/src/+/5132210
  if (!audio_device_ids.empty())
    return content::DesktopMediaID::Parse(audio_device_ids.front());
  return {};
}

bool DoesDeviceMatch(const base::Value& device,
                     const base::Value& device_to_compare,
                     const electron::PermissionType permission_type) {
  if (permission_type ==
          electron::PermissionType{electron::ElectronPermissionType::kHid} ||
      permission_type ==
          electron::PermissionType{electron::ElectronPermissionType::kUsb}) {
    if (device.GetDict().FindInt(kDeviceVendorIdKey) !=
            device_to_compare.GetDict().FindInt(kDeviceVendorIdKey) ||
        device.GetDict().FindInt(kDeviceProductIdKey) !=
            device_to_compare.GetDict().FindInt(kDeviceProductIdKey)) {
      return false;
    }

    const auto* serial_number =
        device_to_compare.GetDict().FindString(kDeviceSerialNumberKey);
    const auto* device_serial_number =
        device.GetDict().FindString(kDeviceSerialNumberKey);

    if (serial_number && device_serial_number &&
        *device_serial_number == *serial_number)
      return true;
  } else if (permission_type ==
             electron::PermissionType{
                 electron::ElectronPermissionType::kSerial}) {
#if BUILDFLAG(IS_WIN)
    const auto* instance_id = device.GetDict().FindString(kDeviceInstanceIdKey);
    const auto* port_instance_id =
        device_to_compare.GetDict().FindString(kDeviceInstanceIdKey);
    if (instance_id && port_instance_id && *instance_id == *port_instance_id)
      return true;
#else
    const auto* serial_number = device.GetDict().FindString(kSerialNumberKey);
    const auto* port_serial_number =
        device_to_compare.GetDict().FindString(kSerialNumberKey);
    if (device.GetDict().FindInt(kVendorIdKey) !=
            device_to_compare.GetDict().FindInt(kVendorIdKey) ||
        device.GetDict().FindInt(kProductIdKey) !=
            device_to_compare.GetDict().FindInt(kProductIdKey) ||
        (serial_number && port_serial_number &&
         *port_serial_number != *serial_number)) {
      return false;
    }

#if BUILDFLAG(IS_MAC)
    const auto* usb_driver_key = device.GetDict().FindString(kUsbDriverKey);
    const auto* port_usb_driver_key =
        device_to_compare.GetDict().FindString(kUsbDriverKey);
    if (usb_driver_key && port_usb_driver_key &&
        *usb_driver_key != *port_usb_driver_key) {
      return false;
    }
#endif  // BUILDFLAG(IS_MAC)
    return true;
#endif  // BUILDFLAG(IS_WIN)
  }
  return false;
}

// partition_id => browser_context
struct PartitionKey {
  PartitionKey(const std::string_view partition, bool in_memory)
      : type_{Type::Partition}, location_{partition}, in_memory_{in_memory} {}

  explicit PartitionKey(const base::FilePath& file_path)
      : type_{Type::Path},
        location_{file_path.AsUTF8Unsafe()},
        in_memory_{false} {}

  friend auto operator<=>(const PartitionKey&, const PartitionKey&) = default;

 private:
  enum class Type { Partition, Path };

  Type type_;
  std::string location_;
  bool in_memory_;
};

[[nodiscard]] auto& ContextMap() {
  static base::NoDestructor<
      std::map<PartitionKey, std::unique_ptr<ElectronBrowserContext>>>
      map;
  return *map;
}

}  // namespace

// static
std::vector<ElectronBrowserContext*> ElectronBrowserContext::BrowserContexts() {
  return base::ToVector(ContextMap(),
                        [](auto& iter) { return iter.second.get(); });
}

bool ElectronBrowserContext::IsValidContext(const void* context) {
  return std::ranges::any_of(ContextMap(), [context](const auto& iter) {
    return iter.second.get() == context;
  });
}

// static
void ElectronBrowserContext::DestroyAllContexts() {
  auto& map = ContextMap();
  // Destroy the default context last (see ba629e3) but keep it in the map
  // meanwhile: the other contexts look it up while they are torn down.
  std::erase_if(map, [](const auto& entry) {
    return entry.first != PartitionKey{"", false};
  });
  map.clear();
}

ElectronBrowserContext::ElectronBrowserContext(
    const PartitionOrPath partition_location,
    bool in_memory,
    ElectronBrowserContext* original_context,
    base::DictValue options)
    : in_memory_pref_store_(new ValueMapPrefStore),
      storage_policy_(base::MakeRefCounted<SpecialStoragePolicy>()),
      protocol_registry_(base::WrapUnique(new ProtocolRegistry(this))),
      in_memory_(in_memory),
      ssl_config_(network::mojom::SSLConfig::New()) {
  // Read options.
  base::CommandLine* command_line = base::CommandLine::ForCurrentProcess();
  use_cache_ = !command_line->HasSwitch(switches::kDisableHttpCache);
  if (auto use_cache_opt = options.FindBool("cache")) {
    use_cache_ = use_cache_opt.value();
  }

  base::StringToInt(command_line->GetSwitchValueASCII(switches::kDiskCacheSize),
                    &max_cache_size_);

  if (auto* path_value = std::get_if<std::reference_wrapper<const std::string>>(
          &partition_location)) {
    base::PathService::Get(DIR_SESSION_DATA, &path_);
    const std::string& partition_loc = path_value->get();
    if (!in_memory && !partition_loc.empty()) {
      path_ = path_.Append(FILE_PATH_LITERAL("Partitions"))
                  .Append(base::FilePath::FromUTF8Unsafe(
                      MakePartitionName(partition_loc)));
    }
  } else if (auto* filepath_partition =
                 std::get_if<std::reference_wrapper<const base::FilePath>>(
                     &partition_location)) {
    const base::FilePath& partition_path = filepath_partition->get();
    path_ = partition_path;
  }

  BrowserContextDependencyManager::GetInstance()->MarkBrowserContextLive(this);
  intercept_state_ = base::MakeRefCounted<InterceptState>();
  intercept_state_->SetIgnoreConnectionsLimitDomains(base::SplitString(
      base::CommandLine::ForCurrentProcess()->GetSwitchValueASCII(
          switches::kIgnoreConnectionsLimit),
      ",", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY));

  // Initialize Pref Registry.
  InitPrefs(original_context);

  cookie_change_notifier_ = std::make_unique<CookieChangeNotifier>(this);

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
  if (!in_memory_) {
    BrowserContextDependencyManager::GetInstance()
        ->CreateBrowserContextServices(this);

    auto* extension_system = static_cast<extensions::ElectronExtensionSystem*>(
        extensions::ExtensionSystem::Get(this));
    extension_system->InitForRegularProfile(true /* extensions_enabled */);
    extension_system->FinishInitialization();
  }
#endif
}

ElectronBrowserContext::~ElectronBrowserContext() {
  DCHECK_CURRENTLY_ON(BrowserThread::UI);

  NotifyWillBeDestroyed();

  // Notify any keyed services of browser context destruction.
  BrowserContextDependencyManager::GetInstance()->DestroyBrowserContextServices(
      this);
  ShutdownStoragePartitions();
}

void ElectronBrowserContext::InitPrefs(
    ElectronBrowserContext* original_context) {
  ScopedAllowBlockingForElectron allow_blocking;
  PrefServiceFactory prefs_factory;
  if (in_memory_) {
    // In-memory sessions are off-the-record contexts of the default one. Like
    // Chrome's incognito profiles, read through to the default session's live
    // prefs but keep all writes in an in-memory overlay so that this session
    // never writes to the default session's Preferences file.
    CHECK(original_context);
    prefs_factory.set_user_prefs(base::MakeRefCounted<OverlayUserPrefStore>(
        original_context->user_pref_store()));
  } else {
    auto prefs_path = GetPath().Append(FILE_PATH_LITERAL("Preferences"));
    user_pref_store_ = base::MakeRefCounted<JsonPrefStore>(prefs_path);
    user_pref_store_->ReadPrefs();  // Synchronous.
    prefs_factory.set_user_prefs(user_pref_store_);
  }

  // Apply any proxy switches from the command line to this session once, here.
  // Session::SetProxy() writes to the same store, so applying them again later
  // would overwrite a proxy the app set with ses.setProxy().
  BrowserProcessImpl::ApplyProxyModeFromCommandLine(in_memory_pref_store());
  prefs_factory.set_command_line_prefs(in_memory_pref_store());

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
  if (!in_memory_) {
    auto* ext_pref_store = new ExtensionPrefStore(
        ExtensionPrefValueMapFactory::GetForBrowserContext(this),
        IsOffTheRecord());
    prefs_factory.set_extension_prefs(ext_pref_store);
  }
#endif

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS) || \
    BUILDFLAG(ENABLE_BUILTIN_SPELLCHECKER)
  auto registry = base::MakeRefCounted<user_prefs::PrefRegistrySyncable>();
#else
  auto registry = base::MakeRefCounted<PrefRegistrySimple>();
#endif

  registry->RegisterFilePathPref(prefs::kSelectFileLastDirectory,
                                 base::FilePath());
  base::FilePath download_dir;
  base::PathService::Get(chrome::DIR_DEFAULT_DOWNLOADS, &download_dir);
  registry->RegisterFilePathPref(prefs::kDownloadDefaultDirectory,
                                 download_dir);
  registry->RegisterDictionaryPref(prefs::kDevToolsFileSystemPaths);
  InspectableWebContents::RegisterPrefs(registry.get());
  MediaDeviceIDSalt::RegisterPrefs(registry.get());
  ZoomLevelDelegate::RegisterPrefs(registry.get());
  PrefProxyConfigTrackerImpl::RegisterPrefs(registry.get());
  ElectronAccessibilityUIMessageHandler::RegisterPrefs(registry.get());
#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
  if (!in_memory_)
    extensions::ExtensionPrefs::RegisterProfilePrefs(registry.get());
  extensions::PermissionsManager::RegisterProfilePrefs(registry.get());
#endif

#if BUILDFLAG(ENABLE_BUILTIN_SPELLCHECKER)
  BrowserContextDependencyManager::GetInstance()
      ->RegisterProfilePrefsForServices(registry.get());

  language::LanguagePrefs::RegisterProfilePrefs(registry.get());
#endif

  prefs_ = prefs_factory.Create(registry.get());
#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS) || \
    BUILDFLAG(ENABLE_BUILTIN_SPELLCHECKER)
  user_prefs::UserPrefs::Set(this, prefs_.get());
#endif

#if BUILDFLAG(ENABLE_BUILTIN_SPELLCHECKER)
  // No configured dictionaries, the default will be en-US
  if (prefs()->GetList(spellcheck::prefs::kSpellCheckDictionaries).empty()) {
    std::string default_code = spellcheck::GetCorrespondingSpellCheckLanguage(
        std::string(base::i18n::GetDefaultIcuLocale().tag_string()));
    if (!default_code.empty()) {
      base::ListValue language_codes;
      language_codes.Append(default_code);
      prefs()->Set(spellcheck::prefs::kSpellCheckDictionaries,
                   base::Value(std::move(language_codes)));
    }
  }
#endif

  // Unique uuid for global shortcuts.
  registry->RegisterStringPref(electron::kElectronGlobalShortcutsUuid,
                               std::string());

#if BUILDFLAG(IS_MAC)
  registry->RegisterStringPref(electron::kWebAuthnTouchIdMetadataSecretPrefName,
                               std::string());
#endif
}

void ElectronBrowserContext::SetUserAgent(const std::string& user_agent) {
  user_agent_ = user_agent;
}

base::FilePath ElectronBrowserContext::GetPath() const {
  return path_;
}

bool ElectronBrowserContext::IsOffTheRecord() {
  return in_memory_;
}

std::string ElectronBrowserContext::GetMediaDeviceIDSalt() {
  if (!media_device_id_salt_)
    media_device_id_salt_ = std::make_unique<MediaDeviceIDSalt>(prefs_.get());
  return media_device_id_salt_->GetSalt();
}

std::unique_ptr<content::ZoomLevelDelegate>
ElectronBrowserContext::CreateZoomLevelDelegate(
    const base::FilePath& partition_path) {
  if (!IsOffTheRecord()) {
    return std::make_unique<ZoomLevelDelegate>(prefs(), partition_path);
  }
  return {};
}

content::DownloadManagerDelegate*
ElectronBrowserContext::GetDownloadManagerDelegate() {
  if (!download_manager_delegate_) {
    download_manager_delegate_ =
        std::make_unique<ElectronDownloadManagerDelegate>(GetDownloadManager());
  }
  return download_manager_delegate_.get();
}

content::BrowserPluginGuestManager* ElectronBrowserContext::GetGuestManager() {
  if (!guest_manager_)
    guest_manager_ = std::make_unique<WebViewManager>();
  return guest_manager_.get();
}

content::PlatformNotificationService*
ElectronBrowserContext::GetPlatformNotificationService() {
  return ElectronBrowserClient::Get()->GetPlatformNotificationService();
}

content::PermissionControllerDelegate*
ElectronBrowserContext::GetPermissionControllerDelegate() {
  if (!permission_manager_)
    permission_manager_ = std::make_unique<ElectronPermissionManager>();
  return permission_manager_.get();
}

storage::SpecialStoragePolicy*
ElectronBrowserContext::GetSpecialStoragePolicy() {
  return storage_policy_.get();
}

std::string ElectronBrowserContext::GetUserAgent() const {
  return user_agent_.value_or(ElectronBrowserClient::Get()->GetUserAgent());
}

content::PreconnectManager* ElectronBrowserContext::GetPreconnectManager() {
  if (!preconnect_manager_) {
    preconnect_manager_delegate_ =
        std::make_unique<ElectronPreconnectManagerDelegate>();
    preconnect_manager_ = content::PreconnectManager::Create(
        preconnect_manager_delegate_->GetWeakPtr(), this);
  }
  return preconnect_manager_.get();
}

std::pair<network::URLLoaderFactoryBuilder,
          mojo::PendingRemote<network::mojom::TrustedURLLoaderHeaderClient>>
ElectronBrowserContext::CreateURLLoaderFactoryBuilder() {
  network::URLLoaderFactoryBuilder factory_builder;

  // Consult the embedder.
  mojo::PendingRemote<network::mojom::TrustedURLLoaderHeaderClient>
      header_client;
  static_cast<content::ContentBrowserClient*>(ElectronBrowserClient::Get())
      ->WillCreateURLLoaderFactory(
          this, nullptr, -1,
          content::ContentBrowserClient::URLLoaderFactoryType::kNavigation,
          url::Origin(), net::IsolationInfo(), std::nullopt,
          ukm::kInvalidSourceIdObj, factory_builder, &header_client, nullptr,
          nullptr, nullptr, nullptr, /*is_for_network_service=*/false);

  return std::make_pair(std::move(factory_builder), std::move(header_client));
}

scoped_refptr<network::SharedURLLoaderFactory>
ElectronBrowserContext::GetURLLoaderFactory() {
  // Like StoragePartitionImpl's browser process factory, rebuild the factory
  // whenever the cached one has been disconnected, e.g. after the Network
  // Service has crashed or restarted.
  if (!url_loader_factory_) {
    url_loader_factory_ =
        base::MakeRefCounted<content::ReconnectableURLLoaderFactory>(
            base::BindRepeating(&ElectronBrowserContext::CreateURLLoaderFactory,
                                weak_factory_.GetWeakPtr()));
  }
  return url_loader_factory_;
}

void ElectronBrowserContext::CreateURLLoaderFactory(
    mojo::PendingRemote<network::mojom::URLLoaderFactory>* out_factory) {
  DCHECK_CURRENTLY_ON(BrowserThread::UI);

  auto [factory_builder, header_client] = CreateURLLoaderFactoryBuilder();

  network::mojom::URLLoaderFactoryParamsPtr params =
      network::mojom::URLLoaderFactoryParams::New();
  params->header_client = std::move(header_client);
  params->process_id = network::OriginatingProcessId::browser();
  params->is_trusted = true;
  params->is_orb_enabled = false;
  // The tests of net module would fail if this setting is true, it seems that
  // the non-NetworkService implementation always has web security enabled.
  params->disable_web_security = false;

  *out_factory =
      std::move(factory_builder)
          .Finish<mojo::PendingRemote<network::mojom::URLLoaderFactory>>(
              GetDefaultStoragePartition()->GetNetworkContext(),
              std::move(params));
}

void ElectronBrowserContext::InterceptedProtocolsChanged() {
  std::vector<std::string> schemes;
  for (const auto& [scheme, handler] : protocol_registry_->intercept_handlers())
    schemes.push_back(scheme);
  intercept_state_->SetInterceptedSchemes(std::move(schemes));
}

scoped_refptr<network::SharedURLLoaderFactory>
ElectronBrowserContext::InterceptURLLoaderFactory(
    mojo::PendingRemote<network::mojom::URLLoaderFactory> factory) {
  return CreateURLLoaderFactoryBuilder().first.Finish(std::move(factory));
}

scoped_refptr<network::SharedURLLoaderFactory>
ElectronBrowserContext::GetFileURLLoaderFactory() {
  if (!file_url_loader_factory_) {
    file_url_loader_factory_ =
        InterceptURLLoaderFactory(AsarURLLoaderFactory::Create());
  }
  return file_url_loader_factory_;
}

content::PushMessagingService*
ElectronBrowserContext::GetPushMessagingService() {
  return nullptr;
}

content::SSLHostStateDelegate*
ElectronBrowserContext::GetSSLHostStateDelegate() {
  return nullptr;
}

content::BackgroundFetchDelegate*
ElectronBrowserContext::GetBackgroundFetchDelegate() {
  return nullptr;
}

content::BackgroundSyncController*
ElectronBrowserContext::GetBackgroundSyncController() {
  return nullptr;
}

content::BrowsingDataRemoverDelegate*
ElectronBrowserContext::GetBrowsingDataRemoverDelegate() {
  return nullptr;
}

content::ClientHintsControllerDelegate*
ElectronBrowserContext::GetClientHintsControllerDelegate() {
  return nullptr;
}

content::StorageNotificationService*
ElectronBrowserContext::GetStorageNotificationService() {
  return nullptr;
}

content::FileSystemAccessPermissionContext*
ElectronBrowserContext::GetFileSystemAccessPermissionContext() {
  return FileSystemAccessPermissionContextFactory::GetForBrowserContext(this);
}

ResolveProxyHelper* ElectronBrowserContext::GetResolveProxyHelper() {
  if (!resolve_proxy_helper_) {
    resolve_proxy_helper_ = base::MakeRefCounted<ResolveProxyHelper>(this);
  }
  return resolve_proxy_helper_.get();
}

network::mojom::SSLConfigPtr ElectronBrowserContext::GetSSLConfig() {
  return ssl_config_.Clone();
}

void ElectronBrowserContext::SetSSLConfig(network::mojom::SSLConfigPtr config) {
  ssl_config_ = std::move(config);
  if (ssl_config_client_) {
    ssl_config_client_->OnSSLConfigUpdated(ssl_config_.Clone());
  }
}

void ElectronBrowserContext::SetSSLConfigClient(
    mojo::Remote<network::mojom::SSLConfigClient> client) {
  ssl_config_client_ = std::move(client);
}

void ElectronBrowserContext::SetDisplayMediaRequestHandler(
    DisplayMediaRequestHandler handler,
    bool use_system_picker) {
  display_media_request_handler_ = handler;
  use_system_picker_ = use_system_picker;
}

#if BUILDFLAG(IS_MAC)
namespace {

// TYPE_NONE opens a picker that offers windows, applications and screens.
// 'browser' asks for a tab, which Electron has none of, so it is treated as no
// preference; displaySurface is a hint and must not fail the request.
content::DesktopMediaID::Type PickerTypeForRequest(
    const content::MediaStreamRequest& request) {
  switch (request.preferred_display_surface) {
    case blink::mojom::PreferredDisplaySurface::WINDOW:
      return content::DesktopMediaID::TYPE_WINDOW;
    case blink::mojom::PreferredDisplaySurface::MONITOR:
      return content::DesktopMediaID::TYPE_SCREEN;
    case blink::mojom::PreferredDisplaySurface::BROWSER:
    case blink::mojom::PreferredDisplaySurface::NO_PREFERENCE:
      // A screen pick is only told apart from a window pick by its display
      // id, which the picker reports from macOS 15.2.
      if (base::mac::MacOSVersion() >= 15'02'00)
        return content::DesktopMediaID::TYPE_NONE;
      return content::DesktopMediaID::TYPE_SCREEN;
  }
}

class SystemPickerRequest;

// The native picker is process-wide and rejects an Open() while another one
// is pending, so requests are turned away here before reaching it.
SystemPickerRequest* g_pending_system_picker_request = nullptr;

void CloseSystemPickerSession(content::DesktopMediaID::Type type,
                              content::DesktopMediaID::Id session_id) {
  content::DesktopMediaID id(type, session_id);
  id.id_type = content::DesktopMediaID::IdType::kNativePickerSession;
  content::GetIOThreadTaskRunner({})->PostTask(
      FROM_HERE,
      base::BindOnce(&content::desktop_capture::CloseNativeScreenCapturePicker,
                     id));
}

// State for one getDisplayMedia() request answered by the system picker.
// Exactly one of the picker/cancel/error callbacks consumes `callback`; if
// none does (e.g. the picker went away), the destructor fails the request.
// SystemPickerRequestOwner fails it when the requesting document goes away.
class SystemPickerRequest
    : public base::RefCountedDeleteOnSequence<SystemPickerRequest> {
 public:
  SystemPickerRequest(const content::MediaStreamRequest& request,
                      content::DesktopMediaID::Type type,
                      content::MediaResponseCallback callback)
      : base::RefCountedDeleteOnSequence<SystemPickerRequest>(
            content::GetUIThreadTaskRunner({})),
        request_(request),
        type_(type),
        callback_(std::move(callback)) {}

  void OnCreated(content::DesktopMediaID::Id session_id) {
    session_id_ = session_id;
    // Failed before the picker reported its session: close it now, and only
    // now release the slot, since the picker rejects an Open() until the
    // close has been posted.
    if (!callback_) {
      CloseSystemPickerSession(type_, session_id);
      ClearPending();
    }
  }

  // For the picker's own cancel/error callbacks: no session will follow.
  void FailFromPicker(blink::mojom::MediaStreamRequestResult result) {
    picker_done_ = true;
    Fail(result);
  }

  void OnSelected(webrtc::DesktopCapturer::Source source) {
    if (!callback_)
      return;
    // A crashed renderer keeps its document until the next navigation, so
    // close the session rather than answer a request nobody is waiting on.
    auto* rfh = content::RenderFrameHost::FromID(request_.render_process_id,
                                                 request_.render_frame_id);
    if (!rfh || !rfh->IsRenderFrameLive()) {
      Fail(
          blink::mojom::MediaStreamRequestResult::FAILED_DUE_TO_SHUTDOWN_OTHER);
      return;
    }
    // Only a screen pick has a display id; an application pick counts as a
    // window, the closest displaySurface.
    picked_type_ = type_ != content::DesktopMediaID::TYPE_NONE ? type_
                   : source.display_id != webrtc::kInvalidDisplayId
                       ? content::DesktopMediaID::TYPE_SCREEN
                       : content::DesktopMediaID::TYPE_WINDOW;
    content::DesktopMediaID media_id(picked_type_, source.id);
    // Serializes with a ":s" suffix so the capture launcher hands the id back
    // to the native picker instead of treating it as a CGWindowID/display id.
    media_id.id_type = content::DesktopMediaID::IdType::kNativePickerSession;
    blink::MediaStreamDevice video_device(request_.video_type,
                                          media_id.ToString(), "Screen");
    video_device.display_media_info = DesktopMediaIDToDisplayMediaInformation(
        nullptr, url::Origin::Create(request_.security_origin), media_id);

    blink::mojom::StreamDevicesSet stream_devices_set;
    stream_devices_set.stream_devices.emplace_back(
        blink::mojom::StreamDevices::New());
    stream_devices_set.stream_devices[0]->video_device = video_device;
    if (GrantsSystemAudio()) {
      // Same loopback device Chrome picks for a system-audio share
      // (GetAudioDeviceId in desktop_capture_devices_util.cc).
      std::string audio_id =
          request_.restrict_own_audio
              ? media::AudioDeviceDescription::kLoopbackWithoutChromeId
          : request_.suppress_local_audio_playback
              ? media::AudioDeviceDescription::kLoopbackWithMuteDeviceId
              : media::AudioDeviceDescription::kLoopbackInputDeviceId;
      blink::MediaStreamDevice audio_device(request_.audio_type, audio_id,
                                            "System audio");
      audio_device.display_media_info = video_device.display_media_info.Clone();
      stream_devices_set.stream_devices[0]->audio_device = audio_device;
    }
    ClearPending();
    std::move(callback_).Run(stream_devices_set,
                             blink::mojom::MediaStreamRequestResult::OK,
                             nullptr);
  }

  // Chrome's GetWindowCaptureAudioType, minus per-app "window" audio: that
  // needs the window's pid, which the picker doesn't expose.
  bool GrantsSystemAudio() const {
    if (request_.audio_type == blink::mojom::MediaStreamType::NO_SERVICE)
      return false;
    if (picked_type_ == content::DesktopMediaID::TYPE_SCREEN)
      return !request_.exclude_system_audio;
    return request_.window_audio_preference ==
           blink::mojom::WindowAudioPreference::kSystem;
  }

  void Fail(blink::mojom::MediaStreamRequestResult result) {
    if (!callback_)
      return;
    // Mirrors DelegatedSourceListCapturer: a session that never produced a
    // stream must be closed or the picker stays active.
    if (session_id_)
      CloseSystemPickerSession(type_, *session_id_);
    // Keep the slot while an Open() is in flight; OnCreated releases it.
    if (session_id_ || picker_done_)
      ClearPending();
    std::move(callback_).Run(blink::mojom::StreamDevicesSet(), result, nullptr);
  }

  void SetPending() { g_pending_system_picker_request = this; }

  content::DesktopMediaID::Type type() const { return type_; }

  base::WeakPtr<SystemPickerRequest> GetWeakPtr() {
    return weak_factory_.GetWeakPtr();
  }

 private:
  friend class base::RefCountedDeleteOnSequence<SystemPickerRequest>;
  friend class base::DeleteHelper<SystemPickerRequest>;

  ~SystemPickerRequest() {
    // The picker dropped its callbacks, so nothing is in flight any more.
    FailFromPicker(
        blink::mojom::MediaStreamRequestResult::FAILED_DUE_TO_SHUTDOWN_OTHER);
    ClearPending();
  }

  void ClearPending() {
    if (g_pending_system_picker_request == this)
      g_pending_system_picker_request = nullptr;
  }

  const content::MediaStreamRequest request_;
  const content::DesktopMediaID::Type type_;
  content::DesktopMediaID::Type picked_type_ =
      content::DesktopMediaID::TYPE_NONE;
  content::MediaResponseCallback callback_;
  std::optional<content::DesktopMediaID::Id> session_id_;
  bool picker_done_ = false;
  base::WeakPtrFactory<SystemPickerRequest> weak_factory_{this};
};

// Lives as long as the requesting document, so navigating away or closing the
// frame fails a request the picker hasn't answered and closes its session.
class SystemPickerRequestOwner
    : public content::DocumentUserData<SystemPickerRequestOwner>,
      public content::WebContentsObserver {
 public:
  ~SystemPickerRequestOwner() override { FailRequest(); }

  // DocumentUserData outlives a crashed renderer until the next navigation
  // (crbug.com/1099237), so the crash itself has to free the picker.
  void RenderFrameDeleted(content::RenderFrameHost* rfh) override {
    if (rfh == &render_frame_host())
      FailRequest();
  }

 private:
  friend class content::DocumentUserData<SystemPickerRequestOwner>;
  DOCUMENT_USER_DATA_KEY_DECL();

  SystemPickerRequestOwner(content::RenderFrameHost* rfh,
                           base::WeakPtr<SystemPickerRequest> request)
      : DocumentUserData(rfh),
        WebContentsObserver(content::WebContents::FromRenderFrameHost(rfh)),
        request_(std::move(request)) {}

  void FailRequest() {
    if (request_)
      request_->Fail(
          blink::mojom::MediaStreamRequestResult::FAILED_DUE_TO_SHUTDOWN_OTHER);
    request_.reset();
  }

  base::WeakPtr<SystemPickerRequest> request_;
};

DOCUMENT_USER_DATA_KEY_IMPL(SystemPickerRequestOwner);

}  // namespace
#endif  // BUILDFLAG(IS_MAC)

void ElectronBrowserContext::DisplayMediaDeviceChosen(
    const content::MediaStreamRequest& request,
    content::MediaResponseCallback callback,
    gin::Arguments* const args) {
  blink::mojom::StreamDevicesSetPtr stream_devices_set =
      blink::mojom::StreamDevicesSet::New();
  v8::Local<v8::Value> result;
  if (!args->GetNext(&result) || result->IsNullOrUndefined()) {
    std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                            blink::mojom::MediaStreamRequestResult::
                                INVALID_DISPLAY_CAPTURE_CONSTRAINTS,
                            nullptr);
    return;
  }
  gin_helper::Dictionary result_dict;
  if (!gin::ConvertFromV8(args->isolate(), result, &result_dict)) {
    args->ThrowTypeError(
        "Display Media Request streams callback must be called with null "
        "or a valid object");
    std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                            blink::mojom::MediaStreamRequestResult::
                                INVALID_DISPLAY_CAPTURE_CONSTRAINTS,
                            nullptr);
    return;
  }
  // The WebContents that called getDisplayMedia(). Capture handles, zoom
  // level and the incognito check are computed relative to it.
  content::WebContents* capturer = content::WebContents::FromRenderFrameHost(
      content::RenderFrameHost::FromID(request.render_process_id,
                                       request.render_frame_id));
  if (!capturer) {
    std::move(callback).Run(
        blink::mojom::StreamDevicesSet(),
        blink::mojom::MediaStreamRequestResult::INVALID_STATE, nullptr);
    return;
  }
  const url::Origin capturer_origin =
      url::Origin::Create(request.security_origin);
  // A WebFrameMain passed as `video` / `audio` selects the WebContents that
  // contains it; content captures whole tabs, not individual frames.
  auto tab_capture_id = [](content::RenderFrameHost* rfh,
                           bool disable_local_echo = false) {
    content::RenderFrameHost* main_frame = rfh->GetOutermostMainFrame();
    return content::WebContentsMediaCaptureId(
               main_frame->GetProcess()->GetDeprecatedID(),
               main_frame->GetRoutingID(), disable_local_echo)
        .ToString();
  };

  stream_devices_set->stream_devices.emplace_back(
      blink::mojom::StreamDevices::New());
  blink::mojom::StreamDevices& devices = *stream_devices_set->stream_devices[0];
  bool video_requested =
      request.video_type != blink::mojom::MediaStreamType::NO_SERVICE;
  bool audio_requested =
      request.audio_type != blink::mojom::MediaStreamType::NO_SERVICE;
  bool has_video = false;
  if (video_requested && result_dict.Has("video")) {
    gin_helper::Dictionary video_dict;
    std::string id;
    std::string name;
    content::RenderFrameHost* rfh;
    if (result_dict.Get("video", &video_dict) && video_dict.Get("id", &id) &&
        video_dict.Get("name", &name)) {
      const auto media_id = content::DesktopMediaID::Parse(id);
#if BUILDFLAG(IS_MAC)
      // On macOS only useSystemPicker issues picker session ids; one passed
      // back through the handler may have come from a renderer.
      if (media_id.id_type ==
          content::DesktopMediaID::IdType::kNativePickerSession) {
        args->ThrowTypeError("video.id is not a valid source id");
        std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                                blink::mojom::MediaStreamRequestResult::
                                    INVALID_DISPLAY_CAPTURE_CONSTRAINTS,
                                nullptr);
        return;
      }
#endif
      blink::MediaStreamDevice video_device(request.video_type, id, name);
      video_device.display_media_info = DesktopMediaIDToDisplayMediaInformation(
          capturer, capturer_origin, media_id);
      devices.video_device = video_device;
    } else if (result_dict.Get("video", &rfh)) {
      if (!rfh) {
        args->ThrowTypeError("video refers to a frame that has been destroyed");
        std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                                blink::mojom::MediaStreamRequestResult::
                                    INVALID_DISPLAY_CAPTURE_CONSTRAINTS,
                                nullptr);
        return;
      }
      auto* captured = content::WebContents::FromRenderFrameHost(rfh);
      blink::MediaStreamDevice video_device(
          request.video_type, tab_capture_id(rfh),
          base::UTF16ToUTF8(captured->GetTitle()));
      video_device.display_media_info = DesktopMediaIDToDisplayMediaInformation(
          capturer, capturer_origin,
          content::DesktopMediaID::Parse(video_device.id));
      devices.video_device = video_device;
    } else {
      args->ThrowTypeError(
          "video must be a WebFrameMain or DesktopCapturerSource");
      std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                              blink::mojom::MediaStreamRequestResult::
                                  INVALID_DISPLAY_CAPTURE_CONSTRAINTS,
                              nullptr);
      return;
    }
    has_video = true;
  }
  if (audio_requested && result_dict.Has("audio")) {
    gin_helper::Dictionary audio_dict;
    std::string id;
    std::string name;
    content::RenderFrameHost* rfh;
    // NB. this is not permitted by the documentation, but is left here as an
    // "escape hatch" for providing an arbitrary name/id if needed in the
    // future.
    if (result_dict.Get("audio", &audio_dict) && audio_dict.Get("id", &id) &&
        audio_dict.Get("name", &name)) {
      blink::MediaStreamDevice audio_device(request.audio_type, id, name);
      audio_device.display_media_info = DesktopMediaIDToDisplayMediaInformation(
          capturer, capturer_origin,
          GetAudioDesktopMediaId(request.requested_audio_device_ids));
      devices.audio_device = audio_device;
    } else if (result_dict.Get("audio", &rfh)) {
      if (!rfh) {
        args->ThrowTypeError("audio refers to a frame that has been destroyed");
        std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                                blink::mojom::MediaStreamRequestResult::
                                    INVALID_DISPLAY_CAPTURE_CONSTRAINTS,
                                nullptr);
        return;
      }
      const bool enable_local_echo =
          result_dict.ValueOrDefault("enableLocalEcho", false);
      blink::MediaStreamDevice audio_device(
          request.audio_type,
          tab_capture_id(rfh, /*disable_local_echo=*/!enable_local_echo),
          "Tab audio");
      audio_device.display_media_info = DesktopMediaIDToDisplayMediaInformation(
          capturer, capturer_origin,
          GetAudioDesktopMediaId(request.requested_audio_device_ids));
      devices.audio_device = audio_device;
    } else if (result_dict.Get("audio", &id)) {
      if (request.restrict_own_audio &&
          id == media::AudioDeviceDescription::kLoopbackInputDeviceId) {
#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN) || BUILDFLAG(IS_CHROMEOS)
        id = media::AudioDeviceDescription::kLoopbackWithoutChromeId;
#else
        id = media::AudioDeviceDescription::kLoopbackInputDeviceId;
#endif
      }
      blink::MediaStreamDevice audio_device(request.audio_type, id,
                                            "System audio");
      audio_device.display_media_info = DesktopMediaIDToDisplayMediaInformation(
          capturer, capturer_origin,
          GetAudioDesktopMediaId(request.requested_audio_device_ids));
      devices.audio_device = audio_device;
    } else {
      args->ThrowTypeError(
          "audio must be a WebFrameMain, \"loopback\" or "
          "\"loopbackWithMute\"");
      std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                              blink::mojom::MediaStreamRequestResult::
                                  INVALID_DISPLAY_CAPTURE_CONSTRAINTS,
                              nullptr);
      return;
    }
  }

  if ((video_requested && !has_video)) {
    args->ThrowTypeError(
        "Video was requested, but no video stream was provided");
    std::move(callback).Run(blink::mojom::StreamDevicesSet(),
                            blink::mojom::MediaStreamRequestResult::
                                INVALID_DISPLAY_CAPTURE_CONSTRAINTS,
                            nullptr);
    return;
  }

  std::move(callback).Run(*stream_devices_set,
                          blink::mojom::MediaStreamRequestResult::OK, nullptr);
}

bool ElectronBrowserContext::ChooseDisplayMediaDevice(
    const content::MediaStreamRequest& request,
    content::MediaResponseCallback callback) {
#if BUILDFLAG(IS_MAC)
  if (use_system_picker_ &&
      api::DesktopCapturer::IsDisplayMediaSystemPickerAvailable()) {
    // Route useSystemPicker: true through upstream's
    // NativeScreenCapturePickerMac, which owns the system picker lifecycle and
    // issues source ids. The JS handler is bypassed (documented behavior).
    // One picker at a time, matching Chromium: a request made while the
    // picker is open is turned away and the open picker keeps its request.
    auto* rfh = content::RenderFrameHost::FromID(request.render_process_id,
                                                 request.render_frame_id);
    if (g_pending_system_picker_request || !rfh) {
      std::move(callback).Run(
          blink::mojom::StreamDevicesSet(),
          blink::mojom::MediaStreamRequestResult::INVALID_STATE, nullptr);
      return true;
    }
    auto state = base::MakeRefCounted<SystemPickerRequest>(
        request, PickerTypeForRequest(request), std::move(callback));
    state->SetPending();
    if (SystemPickerRequestOwner::GetForCurrentDocument(rfh))
      SystemPickerRequestOwner::DeleteForCurrentDocument(rfh);
    SystemPickerRequestOwner::CreateForCurrentDocument(rfh,
                                                       state->GetWeakPtr());
    auto runner = content::GetUIThreadTaskRunner({});
    content::GetIOThreadTaskRunner({})->PostTask(
        FROM_HERE,
        base::BindOnce(
            &content::desktop_capture::OpenNativeScreenCapturePicker,
            state->type(),
            base::BindPostTask(
                runner, base::BindOnce(&SystemPickerRequest::OnCreated, state)),
            base::BindPostTask(
                runner,
                base::BindOnce(&SystemPickerRequest::OnSelected, state)),
            base::BindPostTask(
                runner,
                base::BindOnce(
                    &SystemPickerRequest::FailFromPicker, state,
                    blink::mojom::MediaStreamRequestResult::PERMISSION_DENIED)),
            base::BindPostTask(
                runner,
                base::BindOnce(&SystemPickerRequest::FailFromPicker, state,
                               blink::mojom::MediaStreamRequestResult::
                                   FAILED_DUE_TO_SHUTDOWN_OTHER))));
    return true;
  }
#endif  // BUILDFLAG(IS_MAC)
  if (!display_media_request_handler_)
    return false;
  DisplayMediaResponseCallbackJs callbackJs =
      base::BindOnce(&DisplayMediaDeviceChosen, request, std::move(callback));
  display_media_request_handler_.Run(request, std::move(callbackJs));
  return true;
}

void ElectronBrowserContext::GrantDevicePermission(
    const url::Origin& origin,
    const base::Value& device,
    PermissionType permission_type) {
  granted_devices_[permission_type][origin].push_back(
      std::make_unique<base::Value>(device.Clone()));
}

void ElectronBrowserContext::RevokeDevicePermission(
    const url::Origin& origin,
    const base::Value& device,
    const PermissionType permission_type) {
  const auto& current_devices_it = granted_devices_.find(permission_type);
  if (current_devices_it == granted_devices_.end())
    return;

  const auto& origin_devices_it = current_devices_it->second.find(origin);
  if (origin_devices_it == current_devices_it->second.end())
    return;

  std::erase_if(origin_devices_it->second,
                [&device, &permission_type](auto const& val) {
                  return DoesDeviceMatch(device, *val, permission_type);
                });
}

bool ElectronBrowserContext::CheckDevicePermission(
    const url::Origin& origin,
    const base::Value& device,
    PermissionType permission_type) {
  const auto& current_devices_it = granted_devices_.find(permission_type);
  if (current_devices_it == granted_devices_.end())
    return false;

  const auto& origin_devices_it = current_devices_it->second.find(origin);
  if (origin_devices_it == current_devices_it->second.end())
    return false;

  for (const auto& device_to_compare : origin_devices_it->second) {
    if (DoesDeviceMatch(device, *device_to_compare, permission_type))
      return true;
  }

  return false;
}

// static
ElectronBrowserContext* ElectronBrowserContext::From(
    const std::string& partition,
    bool in_memory,
    base::DictValue options) {
  // In-memory sessions are off-the-record contexts of the default one.
  ElectronBrowserContext* original_context =
      in_memory ? GetDefaultBrowserContext() : nullptr;
  auto& context = ContextMap()[PartitionKey(partition, in_memory)];
  if (!context) {
    context.reset(new ElectronBrowserContext{std::cref(partition), in_memory,
                                             original_context,
                                             std::move(options)});
  }
  return context.get();
}

// static
ElectronBrowserContext* ElectronBrowserContext::GetDefaultBrowserContext(
    base::DictValue options) {
  return ElectronBrowserContext::From("", false, std::move(options));
}

ElectronBrowserContext* ElectronBrowserContext::FromPath(
    const base::FilePath& path,
    base::DictValue options) {
  auto& context = ContextMap()[PartitionKey(path)];
  if (!context) {
    context.reset(
        new ElectronBrowserContext{std::cref(path), /*in_memory=*/false,
                                   /*original_context=*/nullptr,
                                   std::move(options)});
  }
  return context.get();
}

}  // namespace electron
