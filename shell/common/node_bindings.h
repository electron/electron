// Copyright (c) 2013 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_COMMON_NODE_BINDINGS_H_
#define ELECTRON_SHELL_COMMON_NODE_BINDINGS_H_

#include <atomic>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <type_traits>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ptr_exclusion.h"
#include "base/memory/weak_ptr.h"
#include "base/run_loop.h"
#include "base/task/task_observer.h"
#include "base/types/to_address.h"
#include "gin/public/context_holder.h"
#include "shell/common/gin_helper/gin_embedders.h"
#include "shell/common/uv_includes.h"
#include "v8/include/v8-forward.h"

namespace base {
class SingleThreadTaskRunner;
}

namespace node {
class Environment;
class MultiIsolatePlatform;
struct node_module;
}  // namespace node

namespace electron {

// <bundle>/Contents/Resources on macOS, <assets dir>/resources elsewhere;
// process.resourcesPath.
base::FilePath GetResourcesPath();

// A helper class to manage uv_handle_t types, e.g. uv_async_t.
//
// As per the uv docs: "uv_close() MUST be called on each handle before
// memory is released. Moreover, the memory can only be released in
// close_cb or after it has returned." This class encapsulates the work
// needed to follow those requirements.
template <typename T,
          typename std::enable_if<
              // these are the C-style 'subclasses' of uv_handle_t
              std::is_same<T, uv_async_t>::value ||
              std::is_same<T, uv_check_t>::value ||
              std::is_same<T, uv_fs_event_t>::value ||
              std::is_same<T, uv_fs_poll_t>::value ||
              std::is_same<T, uv_idle_t>::value ||
              std::is_same<T, uv_pipe_t>::value ||
              std::is_same<T, uv_poll_t>::value ||
              std::is_same<T, uv_prepare_t>::value ||
              std::is_same<T, uv_process_t>::value ||
              std::is_same<T, uv_signal_t>::value ||
              std::is_same<T, uv_stream_t>::value ||
              std::is_same<T, uv_tcp_t>::value ||
              std::is_same<T, uv_timer_t>::value ||
              std::is_same<T, uv_tty_t>::value ||
              std::is_same<T, uv_udp_t>::value>::type* = nullptr>
class UvHandle {
 public:
  // Value-initialized so a handle that never reaches uv_*_init() reads as
  // UV_UNKNOWN_HANDLE instead of garbage.
  UvHandle() : t_{new T{}} {}
  ~UvHandle() { reset(); }

  UvHandle(UvHandle&& that) {
    t_ = that.t_;
    that.t_ = nullptr;
  }

  UvHandle& operator=(UvHandle&& that) {
    reset();
    t_ = that.t_;
    that.t_ = nullptr;
    return *this;
  }

  UvHandle(const UvHandle&) = delete;
  UvHandle& operator=(const UvHandle&) = delete;

  T* get() { return t_; }
  T* operator->() { return t_; }
  const T* get() const { return t_; }
  const T* operator->() const { return t_; }

  uv_handle_t* handle() { return reinterpret_cast<uv_handle_t*>(t_); }

  // compare by handle pointer address
  auto operator<=>(const UvHandle& that) const = default;

  void reset() {
    auto* h = handle();
    if (h != nullptr) {
      if (uv_handle_get_type(h) == UV_UNKNOWN_HANDLE) {
        // Never initialized, so it is on no loop and there is nothing to
        // close, e.g. NodeBindings::dummy_uv_handle_ when a frame goes away
        // before PrepareEmbedThread() runs.
        delete t_;
      } else {
        DCHECK_EQ(0, uv_is_closing(h));
        uv_close(h, OnClosed);
      }
      t_ = nullptr;
    }
  }

 private:
  static void OnClosed(uv_handle_t* handle) {
    delete reinterpret_cast<T*>(handle);
  }

  RAW_PTR_EXCLUSION T* t_ = {};
};

// Helper for comparing UvHandles and raw uv pointers, e.g. as map keys
struct UvHandleCompare {
  using is_transparent = void;

  template <typename U, typename V>
  bool operator()(U const& u, V const& v) const {
    return base::to_address(u) < base::to_address(v);
  }
};

class NodeBindings : private base::TaskObserver,
                     private base::RunLoop::NestingObserver {
 public:
  enum class BrowserEnvironment { kBrowser, kRenderer, kUtility, kWorker };

  // Integrates |loop|, or a new loop owned by this instance when null.
  static std::unique_ptr<NodeBindings> Create(BrowserEnvironment browser_env,
                                              uv_loop_t* loop);
  static void RegisterBuiltinBindings();
  // Finds one of the bindings RegisterBuiltinBindings() registers for this
  // process type, for callers without a node::Environment.
  static node::node_module* GetLinkedBinding(std::string_view name);
  static bool IsInitialized();

  // Undo node::InitializeOncePerProcess() for this process. Must run before
  // the process exits whenever Node was initialized: among other things it
  // joins the thread Node uses to load CA certificates off the main thread
  // (started the first time `tls` is loaded), which otherwise races exit-time
  // static destruction and abort()s. Safe to call more than once and when Node
  // was never initialized.
  static void TearDownOncePerProcess();

  ~NodeBindings() override;

  // Setup V8, libuv.
  void Initialize(v8::Isolate* isolate, v8::Local<v8::Context> context);

  // Installs the isolate-wide callbacks Node.js needs. Once per isolate; where
  // the environment comes from the Node snapshot, after CreateEnvironment().
  void SetUpIsolate(v8::Isolate* isolate);

  std::vector<std::string> ParseNodeCliFlags();

  // Create the environment and load node.js.
  std::shared_ptr<node::Environment> CreateEnvironment(
      v8::Isolate* isolate,
      v8::Local<v8::Context> context,
      node::MultiIsolatePlatform* platform,
      size_t max_young_generation_size,
      std::vector<std::string> args,
      std::vector<std::string> exec_args,
      std::optional<base::RepeatingCallback<void()>> on_app_code_ready =
          std::nullopt);

  std::shared_ptr<node::Environment> CreateEnvironment(
      v8::Isolate* isolate,
      v8::Local<v8::Context> context,
      node::MultiIsolatePlatform* platform,
      size_t max_young_generation_size = 0,
      std::optional<base::RepeatingCallback<void()>> on_app_code_ready =
          std::nullopt);

  // Load node.js in the environment.
  void LoadEnvironment(node::Environment* env);

  // Prepare embed thread for message loop integration.
  void PrepareEmbedThread();

  // Notify embed thread to start polling after environment is loaded.
  void StartPolling();

  // Stop the embed thread and polling without destroying handles or the loop.
  // After this call, PrepareEmbedThread + StartPolling can restart them.
  // Used by pooled worklets that need to pause the embed thread during
  // environment teardown but reuse the same NodeBindings for the next context.
  void StopPolling();

  // Gets/sets the environment to wrap uv loop.
  void set_uv_env(node::Environment* env);
  node::Environment* uv_env() const { return uv_env_; }

  // Re-registers this instance at the tail of the current thread's task
  // observers so newly added Blink worklet contexts still drain microtasks
  // before DidProcessTask() checks the uv deadline.
  void RefreshTaskObserver();

  [[nodiscard]] constexpr uv_loop_t* uv_loop() { return uv_loop_; }

  // disable copy
  NodeBindings(const NodeBindings&) = delete;
  NodeBindings& operator=(const NodeBindings&) = delete;

  // Blocks until app code is signaled to be loaded via |SetAppCodeLoaded|.
  // Only has an effect if called in the browser process
  void JoinAppCode();

 protected:
  NodeBindings(BrowserEnvironment browser_env, uv_loop_t* loop);

  // Called on the embed thread to wait for the loop's backend to become ready
  // or |timeout| ms (-1 for no timeout), as computed by the main thread.
  virtual void PollEvents(int timeout) = 0;

  // Make the main thread run libuv loop.
  void WakeupMainThread(uint64_t polling_generation);

  // Interrupt the PollEvents.
  void WakeupEmbedThread();

 private:
  // Run the libuv loop for once, unless polling was stopped since
  // |polling_generation| started.
  void UvRunOnce(uint64_t polling_generation);

  // The loop only runs from UvRunOnce(). Timers and immediates started from
  // JS anywhere else wake the embed thread through process.activateUvLoop()
  // (lib/common/init.ts); other handles are picked up by waking the embed
  // thread when the loop's next deadline moved earlier (libuv/libuv#3308),
  // checked after every task, nested ones included, after each microtask
  // checkpoint, when a nested run loop begins under a JS frame, and, in the
  // browser and utility processes, when a top-level call from native code
  // into JS returns.
  void EnableDeadlineChecks(bool enable);
  void WakeupEmbedThreadIfLoopHasEarlierWork();
  static void OnMicrotasksCompleted(v8::Isolate* isolate, void* self);
  static void OnCallCompleted(v8::Isolate* isolate);
  // The browser or utility process's instance; v8::CallCompletedCallback
  // carries no data pointer.
  [[nodiscard]] static NodeBindings*& MainThreadInstance() noexcept;

  // base::TaskObserver
  void WillProcessTask(const base::PendingTask& pending_task,
                       bool was_blocked_or_low_priority) override {}
  void DidProcessTask(const base::PendingTask& pending_task) override;
  // base::RunLoop::NestingObserver
  void OnBeginNestedRunLoop() override;

  // Which environment we are running.
  // "browser" / "renderer" / "worker" / "utility"; names process.type and
  // the internal/electron/js2c/<type>_init bundle.
  std::string_view ProcessType() const;

  const BrowserEnvironment browser_env_;

  // Engaged when this instance created its loop instead of integrating one.
  std::optional<uv_loop_t> owned_loop_;

  // depends-on: owned_loop_
  const raw_ptr<uv_loop_t> uv_loop_;

  // Current thread's MessageLoop.
  scoped_refptr<base::SingleThreadTaskRunner> task_runner_;

  // Choose a reasonable unique index that's higher than any Blink uses
  // and thus unlikely to collide with an existing index.
  static constexpr int kElectronContextEmbedderDataIndex =
      static_cast<int>(gin::kPerContextDataStartIndex) +
      static_cast<int>(kEmbedderElectron);

  // Thread to poll uv events.
  static void EmbedThreadRunner(void* arg);

  // Default callback to indicate when the node environment has finished
  // initializing and the primary import chain is fully resolved and executed
  void SetAppCodeLoaded();

  // Indicates whether polling thread has been created.
  bool initialized_ = false;

  // Whether this instance ran node::InitializeOncePerProcess() and so owns the
  // matching TearDownOncePerProcess() in its destructor.
  bool initialized_node_per_process_ = false;

  // Whether PrepareEmbedThread has initialized the semaphore and async handle.
  // Unlike |initialized_|, this is never reset — the handles live until the
  // destructor.
  bool embed_thread_prepared_ = false;

  // Indicates whether the app code has finished loading
  // for ESM this is async after the module is loaded
  bool app_code_loaded_ = false;

  // Whether the libuv loop has ended.
  std::atomic<bool> embed_closed_{false};

  // Dummy handle to make uv's loop not quit.
  UvHandle<uv_async_t> dummy_uv_handle_;

  // Thread for polling events.
  uv_thread_t embed_thread_;

  // Semaphore to wait for main loop in the embed thread.
  uv_sem_t embed_sem_;

  // uv_backend_timeout() as of the end of the last UvRunOnce(), for the embed
  // thread's next PollEvents(). Handed over through |embed_sem_|.
  int poll_timeout_ = -1;

  // Loop time (uv_now() base) at which that PollEvents() times out; 0 while
  // the embed thread is parked in UvRunOnce(), has been woken, or a zero
  // timeout re-posted UvRunOnce() directly. Main thread.
  uint64_t poll_deadline_ = 0;

  // Bumped by StopPolling(), which can also run underneath a UvRunOnce().
  uint64_t polling_generation_ = 0;

  // Environment that to wrap the uv loop.
  raw_ptr<node::Environment, DanglingUntriaged> uv_env_ = nullptr;

  base::WeakPtrFactory<NodeBindings> weak_factory_{this};
};

// A thread-safe function responsible for loading preload script which runs for
// all node environments (including child processes and workers).
void OnNodePreload(node::Environment* env,
                   v8::Local<v8::Value> process,
                   v8::Local<v8::Value> require);

}  // namespace electron

#endif  // ELECTRON_SHELL_COMMON_NODE_BINDINGS_H_
