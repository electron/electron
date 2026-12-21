// Copyright (c) 2016 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include <algorithm>
#include <array>
#include <cstdint>
#include <map>
#include <optional>
#include <string>

#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/i18n/time_formatting.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/numerics/safe_conversions.h"
#include "base/task/thread_pool.h"
#include "build/build_config.h"
#include "net/base/filename_util.h"
#include "net/base/mime_sniffer.h"
#include "net/base/mime_util.h"
#include "net/base/network_change_notifier.h"
#include "net/http/http_util.h"
#include "services/network/public/cpp/features.h"
#include "services/network/public/cpp/loading_params.h"
#include "services/network/public/mojom/host_resolver.mojom.h"
#include "shell/browser/api/electron_api_web_socket.h"
#include "shell/browser/microtasks_runner.h"
#include "shell/browser/net/resolve_host_function.h"
#include "shell/common/api/electron_api_url_loader.h"
#include "shell/common/asar/asar_util.h"
#include "shell/common/gin_converters/file_path_converter.h"
#include "shell/common/gin_converters/gurl_converter.h"
#include "shell/common/gin_converters/net_converter.h"
#include "shell/common/gin_helper/dictionary.h"
#include "shell/common/gin_helper/error_thrower.h"
#include "shell/common/gin_helper/promise.h"
#include "shell/common/node_includes.h"
#include "shell/common/process_util.h"

#if BUILDFLAG(IS_POSIX)
#include <sys/stat.h>
#elif BUILDFLAG(IS_WIN)
#include <windows.h>
#endif

namespace {

bool IsOnline() {
  return !net::NetworkChangeNotifier::IsOffline();
}

bool IsValidHeaderName(std::string header_name) {
  return net::HttpUtil::IsValidHeaderName(header_name);
}

bool IsValidHeaderValue(std::string header_value) {
  return net::HttpUtil::IsValidHeaderValue(header_value);
}

base::FilePath FileURLToFilePath(v8::Isolate* isolate, const GURL& url) {
  base::FilePath path;
  if (!net::FileURLToFilePath(url, &path))
    gin_helper::ErrorThrower(isolate).ThrowError(
        "Failed to convert URL to file path");
  return path;
}

// What net.fetch() needs to answer a file: URL itself, worked out with the
// calls Chromium's FileURLLoader makes so the response matches the loader's.
struct FileFetchInfo {
  std::string mime_type;
  std::string last_modified;
  // The bytes the loader sends, unless the request has no body.
  std::optional<std::string> body;
};

// Runs on the thread pool. Returns nothing when the URL loader has to handle
// the URL: it fails, it is a network or relative path, an asar archive or
// inside one, anything but a regular file, the loader would sniff its type
// from its contents, or the file does not fit in the data pipe the loader
// fills before anything reads the body. Otherwise reads the file when
// |read_body|, as the loader does for a file this size before the fetch
// resolves.
[[nodiscard]] std::optional<FileFetchInfo> GetFileFetchInfo(
    const GURL& url,
    const bool read_body) {
  base::FilePath path;
  // A network path, such as the one file:////host/share/ names on Windows,
  // goes to the loader, which runs onBeforeRequest before it connects. So
  // does a relative path, such as the one file:///dir/ names on Windows: it
  // resolves against the working directory, which can be on a share.
  if (!net::FileURLToFilePath(url, &path) || !path.IsAbsolute() ||
      path.IsNetwork())
    return {};

  base::FilePath asar_path, relative_path;
  if (asar::GetAsarArchivePath(path, &asar_path, &relative_path,
                               /*allow_root=*/true))
    return {};

  const int64_t max_size = network::GetDataPipeDefaultAllocationSize(
      network::DataPipeAllocationSize::kLargerSizeIfPossible);

  // Only a regular file: opening a FIFO waits for a writer, and a device or
  // socket need not have an end. On POSIX, lstat() tells without opening it
  // and lets non-symlinks skip MakeAbsoluteFilePath() (realpath). On Windows,
  // reparse points (symlinks/junctions) go to the URL loader so we neither
  // read GetFileAttributesEx()'s 0-byte symlink metadata nor follow a link
  // onto a network share before onBeforeRequest.
  base::File::Info info;
  std::string mime_type;
#if BUILDFLAG(IS_POSIX)
  base::stat_wrapper_t file_stat;
  if (base::File::Lstat(path, &file_stat) != 0)
    return {};
  const bool is_symlink = S_ISLNK(file_stat.st_mode);
  if (is_symlink && base::File::Stat(path, &file_stat) != 0)
    return {};
  if (!S_ISREG(file_stat.st_mode))
    return {};
  info.FromStat(file_stat);
  if (info.size < 0 || info.size > max_size)
    return {};
  if (!net::GetMimeTypeFromFile(
          is_symlink ? base::MakeAbsoluteFilePath(path) : path, &mime_type))
    return {};
#else
  if (path.Extension().empty())
    return {};
  WIN32_FILE_ATTRIBUTE_DATA attr_data;
  if (!::GetFileAttributesExW(path.value().c_str(), GetFileExInfoStandard,
                              &attr_data) ||
      (attr_data.dwFileAttributes &
       (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0)
    return {};
  const uint64_t attr_size =
      (static_cast<uint64_t>(attr_data.nFileSizeHigh) << 32) |
      attr_data.nFileSizeLow;
  if (attr_size > static_cast<uint64_t>(max_size))
    return {};
  if (!net::GetMimeTypeFromFile(path, &mime_type))
    return {};
#endif

  // The loader fails an unreadable file before it sends a response.
  base::File file(path, base::File::FLAG_OPEN | base::File::FLAG_READ |
                            base::File::FLAG_WIN_SHARE_DELETE);
  if (!file.IsValid())
    return {};
#if BUILDFLAG(IS_POSIX)
  // Re-verify the opened descriptor so a concurrent replacement between stat()
  // and open() cannot serve a directory or mismatched size/mtime.
  if (base::File::Fstat(file.GetPlatformFile(), &file_stat) != 0 ||
      !S_ISREG(file_stat.st_mode))
    return {};
  info.FromStat(file_stat);
#elif BUILDFLAG(IS_WIN)
  // On Windows, opening a device such as CON doesn't block, but it is no
  // file on disk.
  if (::GetFileType(file.GetPlatformFile()) != FILE_TYPE_DISK ||
      !file.GetInfo(&info) || info.is_directory)
    return {};
#endif
  if (info.size < 0 || info.size > max_size)
    return {};

  // The loader reads the bytes it sniffs before it responds, even when nothing
  // reads the body, and sends the first info.size bytes. A file it can't read
  // that far, or that has fewer bytes now, goes to it.
  if (!read_body) {
    std::array<uint8_t, net::kMaxBytesToSniff> sniff_buf;
    const auto read_size = base::checked_cast<size_t>(
        std::min<int64_t>(info.size, net::kMaxBytesToSniff));
    if (!file.ReadAndCheck(0, base::span(sniff_buf).first(read_size)))
      return {};
    return FileFetchInfo{std::move(mime_type),
                         base::TimeFormatHTTP(info.last_modified),
                         std::nullopt};
  }

  std::string bytes;
  bool read_ok = false;
  bytes.resize_and_overwrite(
      base::checked_cast<size_t>(info.size),
      [&](char* const buf, const size_t count) {
        // SAFETY: std::string::resize_and_overwrite guarantees [buf, buf +
        // count) is valid writable storage.
        const auto span =
            UNSAFE_BUFFERS(base::as_writable_bytes(base::span(buf, count)));
        read_ok = file.ReadAndCheck(0, span);
        return read_ok ? count : 0;
      });
  if (!read_ok)
    return {};

  return FileFetchInfo{std::move(mime_type),
                       base::TimeFormatHTTP(info.last_modified),
                       std::move(bytes)};
}

// Owns in-flight GetFileInfoForFetch() promises so they are dropped on the UI
// thread before JavascriptEnvironment disposes the V8 isolate and CppHeap.
class FileFetchTracker final : public electron::MicrotasksRunner::Observer {
 public:
  [[nodiscard]] static FileFetchTracker& Get() {
    static base::NoDestructor<FileFetchTracker> instance;
    return *instance;
  }

  [[nodiscard]] v8::Local<v8::Promise> Start(v8::Isolate* const isolate,
                                             const GURL& url,
                                             const bool read_body) {
    gin_helper::Promise<v8::Local<v8::Value>> promise(isolate);
    const v8::Local<v8::Promise> handle = promise.GetHandle();
    if (shut_down_)
      return handle;
    const uint64_t id = next_id_++;
    pending_.emplace(id, std::move(promise));
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE,
        {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
         base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN},
        base::BindOnce(&GetFileFetchInfo, url, read_body),
        base::BindOnce(&FileFetchTracker::OnComplete,
                       weak_factory_.GetWeakPtr(), id));
    return handle;
  }

 private:
  friend class base::NoDestructor<FileFetchTracker>;
  FileFetchTracker() { electron::MicrotasksRunner::AddObserver(this); }
  ~FileFetchTracker() override = default;

  void OnBeforeMicrotasksRunnerDispose() override {
    shut_down_ = true;
    weak_factory_.InvalidateWeakPtrs();
    pending_.clear();
  }

  void OnComplete(const uint64_t id, std::optional<FileFetchInfo> info) {
    auto node = pending_.extract(id);
    if (!node)
      return;
    gin_helper::Promise<v8::Local<v8::Value>>& promise = node.mapped();
    v8::Isolate* const isolate = promise.isolate();
    if (!isolate)
      return;
    v8::HandleScope handle_scope(isolate);
    if (!info) {
      promise.Resolve(v8::Null(isolate).As<v8::Value>());
      return;
    }
    auto dict = gin_helper::Dictionary::CreateEmpty(isolate);
    dict.Set("mimeType", info->mime_type);
    dict.Set("lastModified", info->last_modified);
    if (info->body)
      dict.Set("body", electron::api::FileFetchBody::Create(
                           isolate, std::move(*info->body)));
    promise.Resolve(dict.GetHandle());
  }

  bool shut_down_ = false;
  uint64_t next_id_ = 1;
  std::map<uint64_t, gin_helper::Promise<v8::Local<v8::Value>>> pending_;
  base::WeakPtrFactory<FileFetchTracker> weak_factory_{this};
};

// Resolves with { mimeType, lastModified, body }, lastModified as an HTTP
// date and body, when |read_body|, a FileFetchBody with the file's bytes, or
// with null if the URL loader has to handle the URL.
[[nodiscard]] v8::Local<v8::Promise> GetFileInfoForFetch(
    v8::Isolate* const isolate,
    const GURL& url,
    const bool read_body) {
  return FileFetchTracker::Get().Start(isolate, url, read_body);
}

v8::Local<v8::Promise> ResolveHost(
    v8::Isolate* isolate,
    std::string host,
    std::optional<network::mojom::ResolveHostParametersPtr> params) {
  gin_helper::Promise<gin_helper::Dictionary> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();

  auto fn = base::MakeRefCounted<electron::ResolveHostFunction>(
      nullptr, std::move(host), params ? std::move(params.value()) : nullptr,
      base::BindOnce(
          [](gin_helper::Promise<gin_helper::Dictionary> promise,
             int64_t net_error, const std::optional<net::AddressList>& addrs) {
            if (net_error < 0) {
              promise.RejectWithErrorMessage(net::ErrorToString(net_error));
            } else {
              DCHECK(addrs.has_value() && !addrs->empty());

              v8::HandleScope handle_scope(promise.isolate());
              auto dict =
                  gin_helper::Dictionary::CreateEmpty(promise.isolate());
              dict.Set("endpoints", addrs->endpoints());
              promise.Resolve(dict);
            }
          },
          std::move(promise)));

  fn->Run();

  return handle;
}

using electron::api::SimpleURLLoaderWrapper;
using electron::api::WebSocketWrapper;

void Initialize(v8::Local<v8::Object> exports,
                v8::Local<v8::Value> unused,
                v8::Local<v8::Context> context,
                void* priv) {
  v8::Isolate* const isolate = v8::Isolate::GetCurrent();

  gin_helper::Dictionary dict{isolate, exports};
  dict.SetMethod<&IsOnline>("isOnline");
  dict.SetMethod<&IsValidHeaderName>("isValidHeaderName");
  dict.SetMethod<&IsValidHeaderValue>("isValidHeaderValue");
  dict.SetMethod<&SimpleURLLoaderWrapper::Create>("createURLLoader");
  dict.SetMethod<&WebSocketWrapper::Create>("createWebSocket");
  dict.SetMethod<&FileURLToFilePath>("fileURLToFilePath");
  if (electron::IsBrowserProcess())
    dict.SetMethod<&GetFileInfoForFetch>("getFileInfoForFetch");
  dict.SetMethod<&ResolveHost>("resolveHost");
}

}  // namespace

NODE_LINKED_BINDING_CONTEXT_AWARE(electron_common_net, Initialize)
