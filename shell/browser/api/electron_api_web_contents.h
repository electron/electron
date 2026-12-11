// Copyright (c) 2014 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_API_ELECTRON_API_WEB_CONTENTS_H_
#define ELECTRON_SHELL_BROWSER_API_ELECTRON_API_WEB_CONTENTS_H_

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/containers/flat_set.h"
#include "base/functional/callback_forward.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/observer_list.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/devtools/devtools_file_system_indexer.h"
#include "chrome/browser/ui/exclusive_access/exclusive_access_context.h"  // nogncheck
#include "chrome/browser/ui/exclusive_access/exclusive_access_manager.h"
#include "content/common/frame.mojom-forward.h"
#include "content/public/browser/frame_tree_node_id.h"
#include "content/public/browser/global_routing_id.h"
#include "content/public/browser/javascript_dialog_manager.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/render_widget_host.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/common/stop_find_action.h"
#include "electron/buildflags/buildflags.h"
#include "gin/weak_cell.h"
#include "gin/wrappable.h"
#include "printing/buildflags/buildflags.h"
#include "services/network/public/mojom/web_sandbox_flags.mojom-forward.h"
#include "shell/browser/background_throttling_source.h"
#include "shell/browser/event_emitter_mixin.h"
#include "shell/browser/extended_web_contents_observer.h"
#include "shell/browser/osr/osr_drag_delegate.h"
#include "shell/browser/osr/osr_paint_event.h"
#include "shell/browser/ui/inspectable_web_contents_delegate.h"
#include "shell/browser/ui/inspectable_web_contents_view_delegate.h"
#include "shell/common/api/api.mojom-forward.h"
#include "shell/common/gin_helper/constructible.h"
#include "shell/common/gin_helper/self_keep_alive.h"
#include "third_party/blink/public/mojom/css/preferred_color_scheme.mojom.h"
#include "third_party/skia/include/core/SkRegion.h"
#include "ui/gfx/geometry/point.h"
#include "v8/include/cppgc/persistent.h"

#if defined(TOOLKIT_VIEWS) && !BUILDFLAG(IS_MAC)
#include "ui/base/models/image_model.h"
#endif

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
#include "extensions/common/mojom/view_type.mojom-forward.h"

namespace extensions {
class ScriptExecutor;
}
#endif

namespace blink {
struct DeviceEmulationParams;
// enum class PermissionType;
}  // namespace blink

namespace base {
class FilePath;
class Value;
}  // namespace base

namespace content {
enum class KeyboardEventProcessingResult;
class DevToolsAgentHost;
class WebContents;
}  // namespace content

namespace gin {
class Arguments;
}

namespace gin_helper {
class Dictionary;
class PromiseBase;
class ErrorThrower;
template <typename T>
class Handle;
template <typename T>
class Promise;
}  // namespace gin_helper

namespace network {
class ResourceRequestBody;
}

namespace print_to_pdf {
enum class PdfPrintResult;
}  // namespace print_to_pdf

namespace ui {
class Cursor;
}

class DevToolsEyeDropper;

namespace electron {

class DevToolsContextMenu;
class DraggableRegionDebugger;
class ElectronBrowserContext;
class InspectableWebContents;
class WebContentsZoomController;
class WebViewGuestDelegate;
class NativeWindow;
class OffScreenRenderWidgetHostView;
class OffScreenWebContentsView;

namespace api {

class BaseWindow;
class Debugger;
class FrameSubscriber;
class Session;

// Wrapper around the content::WebContents.
class WebContents final : public gin::Wrappable<WebContents>,
                          public ExclusiveAccessContext,
                          public gin_helper::EventEmitterMixin<WebContents>,
                          public gin_helper::Constructible<WebContents>,
                          public content::WebContentsDelegate,
                          private content::RenderWidgetHost::InputEventObserver,
                          private OffScreenDragDelegate,
                          public content::JavaScriptDialogManager,
                          public InspectableWebContentsDelegate,
                          public InspectableWebContentsViewDelegate,
                          public BackgroundThrottlingSource {
 public:
  enum class Type {
    kBackgroundPage,  // An extension background page.
    kBrowserWindow,   // Used by BrowserWindow.
    kBrowserView,     // Used by the JS implementation of BrowserView for
                      // backwards compatibility. Otherwise identical to
                      // kBrowserWindow.
    kRemote,          // Thin wrap around an existing WebContents.
    kWebView,         // Used by <webview>.
    kOffScreen,       // Used for offscreen rendering
  };

  // Create a new WebContents and return the V8 wrapper of it.
  static WebContents* New(v8::Isolate* isolate,
                          const gin_helper::Dictionary& options);

  // Create a new V8 wrapper for an existing |web_content|.
  //
  // The lifetime of |web_contents| will be managed by this class.
  //
  // |expects_owner_window| marks contents that are about to be given an owner
  // window, before 'web-contents-created' reaches any listener; see
  // owned_by_window_.
  static WebContents* CreateAndTake(
      v8::Isolate* isolate,
      std::unique_ptr<content::WebContents> web_contents,
      Type type,
      bool expects_owner_window = false);

  // Get the api::WebContents associated with |web_contents|. Returns nullptr
  // if there is no associated wrapper.
  static WebContents* From(content::WebContents* web_contents);
  static WebContents* FromID(int32_t id);
  static std::vector<cppgc::Persistent<WebContents>> GetWebContentsList();
  // Prefers a focused <webview> guest over its embedder.
  static WebContents* GetFocusedWebContents();

  // Whether to disable draggable regions globally. This can be used to allow
  // events to skip client region hit tests.
  static void SetDisableDraggableRegions(bool disable);

  // Get the V8 wrapper of the |web_contents|, or create one if not existed.
  // Returns nullptr if the existing wrapper has been collected and the
  // contents is awaiting teardown.
  //
  // The lifetime of |web_contents| is NOT managed by this class, and the type
  // of this wrapper is always REMOTE.
  static WebContents* FromOrCreate(v8::Isolate* isolate,
                                   content::WebContents* web_contents);

  static WebContents* CreateFromWebPreferences(
      v8::Isolate* isolate,
      const gin_helper::Dictionary& web_preferences);

  // gin_helper::Constructible
  static void FillObjectTemplate(v8::Isolate*, v8::Local<v8::ObjectTemplate>);
  static const char* GetClassName() { return "WebContents"; }

  static gin::WrapperInfo kWrapperInfo;
  const gin::WrapperInfo* wrapper_info() const override;
  const char* GetHumanReadableName() const override;
  void Trace(cppgc::Visitor* visitor) const override;

  void Destroy();
  // Like Destroy(), but disposes before returning. Only call it from a task of
  // its own, where no Chromium callback for this WebContents can be on the
  // stack. Destroy() defers disposal for that reason.
  void DestroyNow();
  void Close(std::optional<gin_helper::Dictionary> options);
  bool IsDestroyed() const { return destroyed_; }
  cppgc::Persistent<gin::WeakCell<WebContents>> WeakRef();
  content::WebContents* web_contents() const;

  // BackgroundThrottlingSource
  bool GetBackgroundThrottling() const override;

  void SetBackgroundThrottling(bool allowed);
  std::string GetColorScheme() const;
  void SetColorScheme(gin::Arguments* args);
  const std::optional<blink::mojom::PreferredColorScheme>&
  preferred_color_scheme() const {
    return preferred_color_scheme_;
  }
  int32_t GetProcessID() const;
  base::ProcessId GetOSProcessID() const;
  [[nodiscard]] Type type() const { return type_; }
  v8::Local<v8::Value> Clone(v8::Isolate* isolate);
  // webContents.loadURL(url[, options]); see LoadURLPromises for the promise.
  v8::Local<v8::Promise> LoadURL(gin::Arguments* args, const std::string& url);
  void LoadURLWithParams(content::NavigationController::LoadURLParams params);
  void Reload();
  void ReloadIgnoringCache();
  void DownloadURL(const GURL& url, gin::Arguments* args);
  GURL GetURL() const;
  std::u16string GetTitle() const;
  bool IsLoading() const;
  bool IsLoadingMainFrame() const;
  bool IsWaitingForResponse() const;
  void Stop();
  bool CanGoBack() const;
  void GoBack();
  bool CanGoForward() const;
  void GoForward();
  bool CanGoToOffset(int offset) const;
  void GoToOffset(int offset);
  void GoToIndex(int index);
  int GetActiveIndex() const;
  content::NavigationEntry* GetNavigationEntryAtIndex(int index) const;
  bool RemoveNavigationEntryAtIndex(int index);
  std::vector<content::NavigationEntry*> GetHistory() const;
  void ClearHistory();
  v8::Local<v8::Promise> RestoreHistory(
      v8::Isolate* isolate,
      gin_helper::ErrorThrower thrower,
      int index,
      const std::vector<v8::Local<v8::Value>>& entries);
  int GetHistoryLength() const;
  const std::string GetWebRTCIPHandlingPolicy() const;
  void SetWebRTCIPHandlingPolicy(const std::string& webrtc_ip_handling_policy);
  bool IsCaretBrowsingEnabled() const;
  void SetCaretBrowsingEnabled(bool enabled);
  v8::Local<v8::Value> GetWebRTCUDPPortRange(v8::Isolate* isolate) const;
  void SetWebRTCUDPPortRange(gin::Arguments* args);
  std::string GetMediaSourceID(content::WebContents* request_web_contents);
  std::string GetOrCreateDevToolsTargetId();
  bool IsCrashed() const;
  void ForcefullyCrashRenderer();
  void SetUserAgent(const std::string& user_agent);
  std::string GetUserAgent();
  v8::Local<v8::Promise> SavePage(const base::FilePath& full_file_path,
                                  const content::SavePageType& save_type);
  void OpenDevTools(gin::Arguments* args);
  void CloseDevTools();
  bool IsDevToolsOpened();
  bool IsDevToolsFocused();
  std::u16string GetDevToolsTitle();
  void SetDevToolsTitle(const std::u16string& title);
  void ToggleDevTools();
  void EnableDeviceEmulation(const blink::DeviceEmulationParams& params);
  void DisableDeviceEmulation();
  void InspectElement(int x, int y);
  void InspectSharedWorker();
  void InspectSharedWorkerById(const std::string& workerId);
  std::vector<scoped_refptr<content::DevToolsAgentHost>> GetAllSharedWorkers();
  void InspectServiceWorker();
  void SetIgnoreMenuShortcuts(bool ignore);
  void SetAudioMuted(bool muted);
  bool IsAudioMuted();
  bool IsCurrentlyAudible();
  void SetEmbedder(const WebContents* embedder);
  void SetDevToolsWebContents(const WebContents* devtools);
  bool IsBeingCaptured();
  void HandleNewRenderFrame(content::RenderFrameHost* render_frame_host);
  // Runs the wrapper's JS _init and announces it as app
  // 'web-contents-created'.
  void InitializeJS(v8::Isolate* isolate);

  void Print(gin::Arguments* args);
  // Print current page as PDF. Static (with the WebContents as holder) so
  // that a destroyed WebContents gets a rejection rather than a throw.
  static v8::Local<v8::Promise> PrintToPDF(gin::Arguments* args);
  static v8::Local<v8::Promise> GetPrintersAsync(v8::Isolate* isolate);

  void SetNextChildWebPreferences(const gin_helper::Dictionary);

  // Called for renderer-initiated window creation before the child
  // WebContents exists. Runs the window open handler and decides whether the
  // child must be isolated from the opener's process.
  bool OnWillCreateWindow(
      content::RenderFrameHost* opener,
      const GURL& target_url,
      const std::string& frame_name,
      const std::string& raw_features,
      WindowOpenDisposition disposition,
      const content::Referrer& referrer,
      const scoped_refptr<network::ResourceRequestBody>& body,
      bool opener_suppressed,
      bool* no_javascript_access);

  // DevTools workspace api.
  void AddWorkSpace(v8::Isolate* isolate, const base::FilePath& path);
  void RemoveWorkSpace(v8::Isolate* isolate, const base::FilePath& path);

  // Editing commands.
  void Undo();
  void Redo();
  void Cut();
  void Copy();
  void CenterSelection();
  void Paste();
  void PasteAndMatchStyle();
  void Delete();
  void SelectAll();
  void Unselect();
  void ScrollToTopOfDocument();
  void ScrollToBottomOfDocument();
  void AdjustSelectionByCharacterOffset(gin::Arguments* args);
  void Replace(const std::u16string& word);
  void ReplaceMisspelling(const std::u16string& word);
  uint32_t FindInPage(gin::Arguments* args);
  void StopFindInPage(content::StopFindAction action);
  void ShowDefinitionForSelection();
  void CopyImageAt(int x, int y);

  // Focus.
  void Focus();
  bool IsFocused() const;

  // Send WebInputEvent to the page.
  void SendInputEvent(v8::Isolate* isolate, v8::Local<v8::Value> input_event);

  // Subscribe to the frame updates.
  void BeginFrameSubscription(gin::Arguments* args);
  void EndFrameSubscription();

  // Dragging native items.
  void StartDrag(v8::Isolate* isolate, const gin_helper::Dictionary& item);

  // Captures the page with |rect|, |callback| would be called when capturing is
  // done.
  v8::Local<v8::Promise> CapturePage(gin::Arguments* args);

  // Methods for creating <webview>.
  [[nodiscard]] bool is_guest() const { return type_ == Type::kWebView; }
  void AttachToIframe(content::WebContents* embedder_web_contents,
                      std::string embedder_frame_token);
  void DetachFromOuterFrame();

  // Methods for offscreen rendering
  bool IsOffScreen() const;
  void OnPaint(const gfx::Rect& dirty_rect,
               const SkBitmap& bitmap,
               const OffscreenSharedTexture& info);
  void StartPainting();
  void StopPainting();
  bool IsPainting() const;
  void SetFrameRate(int frame_rate);
  int GetFrameRate() const;
  void Invalidate();
  gfx::Size GetSizeForNewRenderView(content::WebContents*) override;

  // Methods for zoom handling.
  void SetZoomLevel(double level);
  double GetZoomLevel() const;
  void SetZoomFactor(gin_helper::ErrorThrower thrower, double factor);
  double GetZoomFactor() const;
  void SetZoomMode(gin_helper::ErrorThrower thrower, const std::string& mode);
  std::string GetZoomMode() const;

  // Callback triggered on permission response.
  void OnEnterFullscreenModeForTab(
      const content::GlobalRenderFrameHostToken& frame_token,
      const blink::mojom::FullscreenOptions& options,
      bool allowed);

  // Returns the web preferences of current WebContents.
  v8::Local<v8::Value> GetLastWebPreferences(v8::Isolate* isolate) const;

  // Returns the owner window.
  v8::Local<v8::Value> GetOwnerBrowserWindow(v8::Isolate* isolate) const;

  // Notifies the web page that there is user interaction.
  void NotifyUserActivation();

  // webContents.send(): resolves the primary main frame here rather than
  // via the mainFrame accessor, so a send crosses into C++ once.
  // send(channel, ...args) to the main frame.
  void Send(gin::Arguments* args);
  void SendInternal(gin::Arguments* args);
  void PostMessage(v8::Isolate* isolate,
                   const std::string& channel,
                   v8::Local<v8::Value> message,
                   std::optional<v8::Local<v8::Value>> transfer);
  void SendImpl(bool internal, gin::Arguments* args);

  // The main frame's renderer-side API, or null with |promise| rejected when
  // there is no live render frame.
  mojom::ElectronFrame* MainFrameRenderer(v8::Isolate* isolate,
                                          gin_helper::PromiseBase& promise);
  v8::Local<v8::Promise> ExecuteJavaScriptInRenderer(
      v8::Isolate* isolate,
      int world_id,
      const std::vector<gin_helper::Dictionary>& sources,
      bool has_user_gesture);
  v8::Local<v8::Promise> InsertCSS(gin::Arguments* args,
                                   const std::string& css);
  v8::Local<v8::Promise> RemoveInsertedCSS(v8::Isolate* isolate,
                                           const std::u16string& key);
  v8::Local<v8::Promise> InsertText(v8::Isolate* isolate,
                                    const std::string& text);
  v8::Local<v8::Promise> SetVisualZoomLevelLimits(v8::Isolate* isolate,
                                                  double min_level,
                                                  double max_level);
  v8::Local<v8::Promise> TakeHeapSnapshot(v8::Isolate* isolate,
                                          const base::FilePath& file_path);
  v8::Local<v8::Promise> GetProcessMemoryInfo(gin::Arguments* args);

  // content::WebContentsDelegate:
  bool HandleContextMenu(content::RenderFrameHost& render_frame_host,
                         const content::ContextMenuParams& params) override;

  // Properties.
  int32_t ID() const { return id_; }
  v8::Local<v8::Value> Session(v8::Isolate* isolate);
  api::Session* session() const { return session_.Get(); }
  content::WebContents* HostWebContents() const;
  v8::Local<v8::Value> DevToolsWebContents(v8::Isolate* isolate);
  v8::Local<v8::Value> Debugger(v8::Isolate* isolate);
  content::RenderFrameHost* MainFrame();
  content::RenderFrameHost* Opener();
  content::RenderFrameHost* FocusedFrame();

  [[nodiscard]] WebContentsZoomController* GetZoomController() const;

  void AddObserver(ExtendedWebContentsObserver* obs) {
    observers_.AddObserver(obs);
  }
  void RemoveObserver(ExtendedWebContentsObserver* obs) {
    // Trying to remove from an empty collection leads to an access violation
    if (!observers_.empty())
      observers_.RemoveObserver(obs);
  }

  bool EmitNavigationEvent(const std::string& event,
                           content::NavigationHandle* navigation_handle);
  // 'did-fail-load'; the frame ids are omitted from the event when -1.
  void EmitDidFailLoad(int error_code,
                       std::string_view error_description,
                       const GURL& url,
                       bool is_main_frame,
                       int frame_process_id = -1,
                       int frame_routing_id = -1);

  WebContents* embedder() const;

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
  extensions::ScriptExecutor* script_executor();
#endif

  // Set the window as owner window.
  void SetOwnerWindow(NativeWindow* owner_window);
  void SetConsoleMessageObserved(bool observed) {
    console_message_observed_ = observed;
  }
  void SetOwnerWindow(content::WebContents* web_contents,
                      NativeWindow* owner_window);
  void SetOwnerBaseWindow(std::optional<BaseWindow*> owner_window);

  // Returns the WebContents managed by this delegate.
  content::WebContents* GetWebContents() const;

  // Returns the WebContents of devtools.
  content::WebContents* GetDevToolsWebContents() const;
  // As above but null unless DevTools (managed or external) are open, i.e.
  // what `devToolsWebContents` is non-null for.
  content::WebContents* GetOpenDevToolsWebContents() const;

  InspectableWebContents* inspectable_web_contents() const;

  NativeWindow* owner_window() const;

  bool is_html_fullscreen() const { return html_fullscreen_; }

  void set_fullscreen_frame(content::RenderFrameHost* rfh);

  // mojom::ElectronWebContentsUtility
  void OnFirstNonEmptyLayout(content::RenderFrameHost* render_frame_host);
  void SetTemporaryZoomLevel(double level);

  void SetImageAnimationPolicy(const std::string& new_policy);

  // content::RenderWidgetHost::InputEventObserver:
  bool OnMouseEvent(const blink::WebMouseEvent& event);
  void OnInputEvent(const content::RenderWidgetHost& rfh,
                    const blink::WebInputEvent& event,
                    input::InputEventSource source) override;

  // OffScreenDragDelegate:
  void OnOffScreenDragStart(const gfx::ImageSkia& image,
                            const gfx::Vector2d& image_offset,
                            blink::DragOperationsMask allowed_ops) override;
  void OnOffScreenDragUpdate(ui::mojom::DragOperation operation) override;
  void OnOffScreenDragEnd(ui::mojom::DragOperation operation,
                          bool cancelled) override;

  // content::JavaScriptDialogManager:
  void RunJavaScriptDialog(content::WebContents* web_contents,
                           content::RenderFrameHost* rfh,
                           content::JavaScriptDialogType dialog_type,
                           const std::u16string& message_text,
                           const std::u16string& default_prompt_text,
                           DialogClosedCallback callback,
                           bool* did_suppress_message) override;
  void RunBeforeUnloadDialog(content::WebContents* web_contents,
                             content::RenderFrameHost* rfh,
                             bool is_reload,
                             DialogClosedCallback callback) override;
  void CancelDialogs(content::WebContents* web_contents,
                     bool reset_state) override;
  DialogClosedCallback ResyncFocusAfterDialog(DialogClosedCallback callback);
#if defined(USE_AURA)
  void ResyncViewFocus();
#endif

  void SetBackgroundColor(std::optional<SkColor> color);

  void PDFReadyToPrint();

  SkRegion* draggable_region();

  DraggableRegionDebugger* draggable_region_debugger() const;

  // disable copy
  WebContents(const WebContents&) = delete;
  WebContents& operator=(const WebContents&) = delete;

  // Does not manage lifetime of |web_contents|.
  WebContents(v8::Isolate* isolate, content::WebContents* web_contents);
  // Takes over ownership of |web_contents|.
  WebContents(v8::Isolate* isolate,
              std::unique_ptr<content::WebContents> web_contents,
              Type type);
  // Creates a new content::WebContents.
  WebContents(v8::Isolate* isolate, const gin_helper::Dictionary& options);
  ~WebContents() override;

 private:
  class NativeLifecycle;
  using MediaPlayerInfo = content::WebContentsObserver::MediaPlayerInfo;
  void Observe(content::WebContents* contents);

  // An openDevTools() that arrived while these contents were still being
  // attached to their BrowserWindow, replayed from SetOwnerWindow(). Holds the
  // caller's raw options rather than a resolved dock state: resolving it is
  // exactly what has to wait for the owner.
  struct PendingDevToolsOpen {
    // Unset when no mode was passed, which differs from an explicit ''.
    std::optional<std::string> mode;
    bool activate = true;
    std::string title;
    // What inspect calls made while the open was pending should show once it
    // runs. A worker takes precedence over an element, whatever the order: once
    // a worker's agent is attached, InspectElement() does nothing.
    std::optional<gfx::Point> inspect_point;     // inspectElement()
    std::optional<std::string> attach_agent_id;  // the worker inspectors
  };

  // Resolves the dock state and shows DevTools right away. OpenDevTools() may
  // defer instead; the inspect calls use this when nothing is pending, and
  // otherwise ride along with the pending request.
  void ShowDevToolsNow(const std::optional<std::string>& mode,
                       bool activate,
                       const std::string& title);

  // Shows DevTools attached to |host|, or, while an open is pending, records
  // |host| to be attached once that open runs.
  void AttachDevToolsTo(const scoped_refptr<content::DevToolsAgentHost>& host);

  // Runs a deferred openDevTools(), if there is one, with whatever owner window
  // these contents have by now, then applies any inspect target recorded
  // alongside it.
  void FlushPendingDevToolsOpen();

  base::flat_set<GURL> last_favicon_urls_;

  // Creates a InspectableWebContents object and takes ownership of
  // |web_contents|.
  void InitWithWebContents(std::unique_ptr<content::WebContents> web_contents,
                           ElectronBrowserContext* browser_context,
                           bool is_guest);

  void InitWithSessionAndOptions(
      v8::Isolate* isolate,
      std::unique_ptr<content::WebContents> web_contents,
      ElectronBrowserContext* browser_context,
      const gin_helper::Dictionary& options);

#if BUILDFLAG(ENABLE_ELECTRON_EXTENSIONS)
  void InitWithExtensionView(v8::Isolate* isolate,
                             content::WebContents* web_contents,
                             extensions::mojom::ViewType view_type);
#endif

  void ReconcileCaretBrowsingCount(bool enabled);

  // content::WebContentsDelegate:
  void WebContentsCreatedWithFullParams(
      content::WebContents* source_contents,
      int opener_render_process_id,
      int opener_render_frame_id,
      const content::mojom::CreateNewWindowParams& params,
      content::WebContents* new_contents) override;
  void MaybeOverrideCreateParamsForNewWindow(
      content::WebContents::CreateParams* create_params) override;
  content::WebContents* AddNewContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> new_contents,
      const GURL& target_url,
      WindowOpenDisposition disposition,
      const blink::mojom::WindowFeatures& window_features,
      bool user_gesture,
      bool* was_blocked) override;
  content::WebContents* OpenURLFromTab(
      content::WebContents* source,
      const content::OpenURLParams& params,
      base::OnceCallback<void(content::NavigationHandle&)>
          navigation_handle_callback) override;
  // Opens |params| in a new WebContents created in |source|'s browser context,
  // going through the same app hooks as a renderer-created popup.
  void OpenURLInNewWebContents(content::WebContents* source,
                               const content::OpenURLParams& params,
                               network::mojom::WebSandboxFlags sandbox_flags);
  // Records what a child WebContents was opened with and attaches the
  // webPreferences the app's window-open handler left for it.
  void AdoptChildWebContents(
      content::WebContents* new_contents,
      const GURL& url,
      const std::string& frame_name,
      const content::Referrer& referrer,
      const std::string& raw_features,
      const scoped_refptr<network::ResourceRequestBody>& body);
  void BeforeUnloadFired(content::WebContents* tab,
                         bool proceed,
                         bool* proceed_to_fire_unload) override;
  void SetContentsBounds(content::WebContents* source,
                         const gfx::Rect& pos) override;
  void CloseContents(content::WebContents* source) override;
  void ActivateContents(content::WebContents* contents) override;
  void UpdateTargetURL(content::WebContents* source, const GURL& url) override;
  bool HandleKeyboardEvent(content::WebContents* source,
                           const input::NativeWebKeyboardEvent& event) override;
  bool PlatformHandleKeyboardEvent(content::WebContents* source,
                                   const input::NativeWebKeyboardEvent& event);
  content::KeyboardEventProcessingResult PreHandleKeyboardEvent(
      content::WebContents* source,
      const input::NativeWebKeyboardEvent& event) override;
  void ContentsZoomChange(bool zoom_in) override;
  void EnterFullscreenModeForTab(
      content::RenderFrameHost* requesting_frame,
      const blink::mojom::FullscreenOptions& options) override;
  void ExitFullscreenModeForTab(content::WebContents* source) override;
  void RendererUnresponsive(
      content::WebContents* source,
      content::RenderWidgetHost* render_widget_host,
      base::RepeatingClosure hang_monitor_restarter) override;
  bool SaveFrame(const GURL& url,
                 const content::Referrer& referrer,
                 content::RenderFrameHost* rfh) override;
  void RendererResponsive(
      content::WebContents* source,
      content::RenderWidgetHost* render_widget_host) override;
  void OnRequestPointerLock(content::WebContents* web_contents,
                            bool user_gesture,
                            bool last_unlocked_by_target,
                            bool allowed);
  void RequestPointerLock(content::WebContents* web_contents,
                          bool user_gesture,
                          bool last_unlocked_by_target) override;
  void LostPointerLock() override;
  void OnRequestKeyboardLock(content::WebContents* web_contents,
                             bool esc_key_locked,
                             bool allowed);
  void RequestKeyboardLock(content::WebContents* web_contents,
                           bool esc_key_locked) override;
  void CancelKeyboardLockRequest(content::WebContents* web_contents) override;
  bool CheckMediaAccessPermission(content::RenderFrameHost* render_frame_host,
                                  const url::Origin& security_origin,
                                  blink::mojom::MediaStreamType type) override;
  void RequestMediaAccessPermission(
      content::WebContents* web_contents,
      const content::MediaStreamRequest& request,
      content::MediaResponseCallback callback) override;
  content::JavaScriptDialogManager* GetJavaScriptDialogManager(
      content::WebContents* source) override;
  void OnAudioStateChanged(bool audible);
  void UpdatePreferredSize(content::WebContents* web_contents,
                           const gfx::Size& pref_size) override;
  void DraggableRegionsChanged(
      const std::vector<blink::mojom::DraggableRegionPtr>& regions,
      content::WebContents* contents) override;
#if BUILDFLAG(ENABLE_PRINTING)
  void PrintCrossProcessSubframe(
      content::WebContents* web_contents,
      const gfx::Rect& rect,
      int document_cookie,
      content::RenderFrameHost* subframe_host) const override;
#endif

  // content::WebContentsObserver:
  void BeforeUnloadFired(bool proceed);
  void OnBackgroundColorChanged();
  void RenderFrameCreated(content::RenderFrameHost* render_frame_host);
  static void RenderFrameDeleted(content::RenderFrameHost* render_frame_host);
  static void RenderFrameHostChanged(content::RenderFrameHost* old_host,
                                     content::RenderFrameHost* new_host);
  static void FrameDeleted(content::FrameTreeNodeId frame_tree_node_id);
  void RenderViewDeleted(content::RenderViewHost*);
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus status);
  void DOMContentLoaded(content::RenderFrameHost* render_frame_host);
  void DidFinishLoad(content::RenderFrameHost* render_frame_host,
                     const GURL& validated_url);
  void DidFailLoad(content::RenderFrameHost* render_frame_host,
                   const GURL& validated_url,
                   int error_code);
  void DidStartLoading();
  void DidStopLoading();
  void DidStartNavigation(content::NavigationHandle* navigation_handle);
  void DidRedirectNavigation(content::NavigationHandle* navigation_handle);
  void ReadyToCommitNavigation(content::NavigationHandle* navigation_handle);
  // Pushes the preload script list (plus contents + process info for a
  // sandboxed renderer) over the frame's associated mojo channel, ahead of
  // CommitNavigation, for documents that will run preloads.
  void MaybeSendRendererStartupData(
      content::NavigationHandle* navigation_handle);
  // |url| and |origin| are those of the document the preloads will run in,
  // matched against each session preload's URL filters.
  void SendRendererStartupData(content::RenderFrameHost* rfh,
                               const GURL& url,
                               const url::Origin& origin);
  void DidFinishNavigation(content::NavigationHandle* navigation_handle);
  void DidReceiveFindReply(int request_id,
                           int number_of_matches,
                           const gfx::Rect& selection_rect,
                           int active_match_ordinal,
                           bool final_update);
  void WebContentsDestroyed();
  void NavigationEntryCommitted(
      const content::LoadCommittedDetails& load_details);
  void TitleWasSet(content::NavigationEntry* entry);
  void DidUpdateFaviconURL(content::RenderFrameHost* render_frame_host,
                           const std::vector<blink::mojom::FaviconURLPtr>& urls,
                           blink::mojom::FaviconUpdateReason reason);
  void NotifyPageTitleUpdated(const content::NavigationEntry* entry,
                              bool from_same_document_history_navigation);
  void MediaStartedPlaying(const MediaPlayerInfo& video_type,
                           const content::MediaPlayerId& id);
  void MediaStoppedPlaying(
      const MediaPlayerInfo& video_type,
      const content::MediaPlayerId& id,
      content::WebContentsObserver::MediaStoppedReason reason);
  void DidChangeThemeColor();
  void OnCursorChanged(const ui::Cursor& cursor);
  void DidAcquireFullscreen(content::RenderFrameHost* rfh);
  void OnWebContentsFocused(content::RenderWidgetHost* render_widget_host);
  void OnWebContentsLostFocus(content::RenderWidgetHost* render_widget_host);
  void OnDidAddMessageToConsole(
      content::RenderFrameHost* source_frame,
      blink::mojom::ConsoleMessageLevel level,
      const std::u16string& message,
      int32_t line_no,
      const std::u16string& source_id,
      const std::optional<std::u16string>& untrusted_stack_trace);

  // InspectableWebContentsDelegate:
  void DevToolsReloadPage() override;

  // InspectableWebContentsViewDelegate:
  void DevToolsFocused() override;
  void DevToolsOpened() override;
  void DevToolsClosed() override;
  void DevToolsResized() override;

  ElectronBrowserContext* GetBrowserContext() const;

  void Dispose();
  void DetachNativeCallbacks();

  // Posted from PrimaryMainFrameRenderProcessGone(); see the comment there.
  void EmitRenderProcessGone(base::TerminationStatus status, int exit_code);

  // Posts |navigate| and returns true while DidStopLoading is emitting for a
  // load that ended because its renderer died; otherwise returns false.
  bool PostNavigationInRendererTeardown(base::OnceClosure navigate);

  OffScreenWebContentsView* GetOffScreenWebContentsView() const;
  OffScreenRenderWidgetHostView* GetOffScreenRenderWidgetHostView() const;

  void InitZoomController(content::WebContents* web_contents,
                          const gin_helper::Dictionary& options);

  // content::WebContentsDelegate:
  bool CanOverscrollContent() override;
  std::unique_ptr<content::EyeDropper> OpenEyeDropper(
      content::RenderFrameHost* frame,
      content::EyeDropperListener* listener) override;
  void RunFileChooser(content::RenderFrameHost* render_frame_host,
                      scoped_refptr<content::FileSelectListener> listener,
                      const blink::mojom::FileChooserParams& params) override;
  void EnumerateDirectory(content::WebContents* web_contents,
                          scoped_refptr<content::FileSelectListener> listener,
                          const base::FilePath& path) override;

  // ExclusiveAccessContext:
  Profile* GetProfile() override;
  bool IsFullscreen() const override;
  void EnterFullscreen(const url::Origin& origin,
                       ExclusiveAccessBubbleType bubble_type,
                       FullscreenTabParams fullscreen_tab_params) override;
  void ExitFullscreen() override {}
  void UpdateExclusiveAccessBubble(
      const ExclusiveAccessBubbleParams& params,
      ExclusiveAccessBubbleHideCallback bubble_first_hide_callback) override {}
  void OnExclusiveAccessUserInput() override {}
  content::WebContents* GetWebContentsForExclusiveAccess() override;
  bool CanUserEnterFullscreen() const override;
  bool CanUserExitFullscreen() const override;
  bool IsExclusiveAccessBubbleDisplayed() const override;

  // content::WebContentsDelegate
  bool IsFullscreenForTabOrPending(const content::WebContents* source) override;
  content::FullscreenState GetFullscreenState(
      const content::WebContents* web_contents) const override;
  bool TakeFocus(content::WebContents* source, bool reverse) override;
  content::PictureInPictureResult EnterPictureInPicture(
      content::WebContents* web_contents) override;
  void ExitPictureInPicture() override;
  bool ShouldFocusPageAfterCrash(content::WebContents* source) override;

  // InspectableWebContentsDelegate:
  void DevToolsSaveToFile(const std::string& url,
                          const std::string& content,
                          bool save_as,
                          bool is_base64) override;
  void DevToolsAppendToFile(const std::string& url,
                            const std::string& content) override;
  void DevToolsRequestFileSystems() override;
  void DevToolsAddFileSystem(const std::string& type,
                             const base::FilePath& file_system_path) override;
  void DevToolsRemoveFileSystem(
      const base::FilePath& file_system_path) override;
  void DevToolsIndexPath(int request_id,
                         const std::string& file_system_path,
                         const std::string& excluded_folders_message) override;
  void DevToolsOpenInNewTab(const std::string& url) override;
  void DevToolsOpenSearchResultsInNewTab(const std::string& query) override;
  void DevToolsStopIndexing(int request_id) override;
  void DevToolsSearchInPath(int request_id,
                            const std::string& file_system_path,
                            const std::string& query) override;
  void DevToolsSetEyeDropperActive(bool active) override;

  // InspectableWebContentsViewDelegate:
#if defined(TOOLKIT_VIEWS) && !BUILDFLAG(IS_MAC)
  ui::ImageModel GetDevToolsWindowIcon() override;
#endif
#if BUILDFLAG(IS_LINUX)
  void GetDevToolsWindowWMClass(std::string* name,
                                std::string* class_name) override;
#endif

  void ColorPickedInEyeDropper(int r, int g, int b, int a);

  // DevTools index event callbacks.
  void OnDevToolsIndexingWorkCalculated(int request_id,
                                        const std::string& file_system_path,
                                        int total_work);
  void OnDevToolsIndexingWorked(int request_id,
                                const std::string& file_system_path,
                                int worked);
  void OnDevToolsIndexingDone(int request_id,
                              const std::string& file_system_path);
  void OnDevToolsSearchCompleted(int request_id,
                                 const std::string& file_system_path,
                                 const std::vector<std::string>& file_paths);

  // Set fullscreen mode triggered by html api.
  void SetHtmlApiFullscreen(bool enter_fullscreen);
  // Update the html fullscreen flag in both browser and renderer.
  void UpdateHtmlApiFullscreen(bool fullscreen);

  void OnReadAvailableTypes(
      const content::ContextMenuParams& params,
      content::GlobalRenderFrameHostId render_frame_host_id,
      std::vector<std::u16string> types);

  [[nodiscard]] bool CanGoToIndex(int index) const;

  [[nodiscard]] static bool ShouldIgnoreMenuShortcutsFor(
      content::WebContents* source);

  cppgc::Member<api::Session> session_;
  v8::TracedReference<v8::Value> devtools_web_contents_;
  cppgc::Member<api::Debugger> debugger_;

  // The host webcontents that may contain this webcontents.
  cppgc::WeakMember<WebContents> embedder_;

  // The type of current WebContents.
  Type type_ = Type::kBrowserWindow;

  // Whether an owner window is on its way: set for contents a BrowserWindow
  // creates, and for window.open() children until AddNewContents() returns.
  // Unlike owner_window(), this is already known while 'web-contents-created'
  // runs, before SetOwnerWindow() does.
  bool owned_by_window_ = false;

  // While a request is pending, isDevToolsOpened() returns false: nothing has
  // been opened yet. It is replayed as soon as the owner arrives, or when the
  // creation that promised one finishes without it, both synchronously, so this
  // is only observable from inside a 'web-contents-created' listener —
  // openDevTools(); isDevToolsOpened() is false there.
  std::optional<PendingDevToolsOpen> pending_devtools_open_;

  // Weather the guest view should be transparent
  bool guest_transparent_ = true;

  int32_t id_;

  // Whether background throttling is disabled.
  bool background_throttling_ = true;

  bool ignore_menu_shortcuts_ = false;

  // Kept by JS while 'console-message' has listeners.
  bool console_message_observed_ = false;

  // Whether to enable devtools.
  bool enable_devtools_ = true;

  // Observers of this WebContents.
  base::ObserverList<ExtendedWebContentsObserver,
                     false,
                     base::ObserverListReentrancyPolicy::kAllowReentrancy>
      observers_;

  v8::TracedReference<v8::Value> pending_child_web_preferences_;

  std::optional<blink::mojom::PreferredColorScheme> preferred_color_scheme_;

  bool offscreen_ = false;

  // Whether offscreen rendering use gpu shared texture
  bool offscreen_use_shared_texture_ = false;
  std::string offscreen_shared_texture_pixel_format_ = "argb";

  // Use 1.0f for consistent behavior.
  float offscreen_device_scale_factor_ = 1.0f;

  // Post 'offscreen-drag-end' instead of emitting it synchronously.
  bool defer_offscreen_drag_end_ = false;

  // Whether window is fullscreened by HTML5 api.
  bool html_fullscreen_ = false;

  // Whether window is fullscreened by window api.
  bool native_fullscreen_ = false;

  const scoped_refptr<DevToolsFileSystemIndexer> devtools_file_system_indexer_ =
      base::MakeRefCounted<DevToolsFileSystemIndexer>();

  std::optional<GURL> pending_unload_url_ = std::nullopt;

  // Maps url to file path, used by the file requests sent from devtools.
  typedef std::map<std::string, base::FilePath> PathsMap;
  PathsMap saved_files_;

  // Map id to index job, used for file system indexing requests from devtools.
  typedef std::
      map<int, scoped_refptr<DevToolsFileSystemIndexer::FileSystemIndexingJob>>
          DevToolsIndexingJobsMap;
  DevToolsIndexingJobsMap devtools_indexing_jobs_;

  const scoped_refptr<base::SequencedTaskRunner> file_task_runner_ =
      base::ThreadPool::CreateSequencedTaskRunner({base::MayBlock()});

#if BUILDFLAG(ENABLE_PRINTING)
  const scoped_refptr<base::TaskRunner> print_task_runner_;
#endif

  // Track navigation state in order to avoid potential re-entrancy crashes
  // in LoadURL. Checked by LoadURL to reject re-entrant navigation attempts.
  bool is_safe_to_delete_ = true;

  // Set by DidFinishNavigation when content discards a navigation because
  // its renderer died; consumed by the DidStopLoading that follows, which
  // holds in_renderer_teardown_ for the duration of its emit.
  bool navigation_discarded_by_process_gone_ = false;
  bool in_renderer_teardown_ = false;

  std::optional<SkRegion> draggable_region_;

  // Owns native resources and weakly forwards callbacks; deferred on GC so
  // native teardown never runs during sweeping.
  std::unique_ptr<NativeLifecycle> native_lifecycle_;

  bool destroyed_ = false;
  bool disposing_ = false;
  gin_helper::SelfKeepAlive<WebContents> keep_alive_{nullptr};
  gin::WeakCellFactory<WebContents> weak_factory_{this};
};

}  // namespace api

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_API_ELECTRON_API_WEB_CONTENTS_H_
