// Copyright (c) 2024 Microsoft, GmbH
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/file_system_access/file_system_access_permission_context.h"

#include <algorithm>
#include <string>
#include <utility>

#include "base/base_paths.h"
#include "base/feature_list.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/function_ref.h"
#include "base/json/values_util.h"
#include "base/path_service.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/types/expected.h"
#include "base/values.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/file_system_access/chrome_file_system_access_permission_context.h"  // nogncheck
#include "chrome/browser/file_system_access/file_system_access_features.h"
#include "chrome/common/chrome_paths.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/disallow_activation_reason.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/web_contents.h"
#include "gin/data_object_builder.h"
#include "shell/browser/api/electron_api_session.h"
#include "shell/browser/api/electron_api_web_contents.h"
#include "shell/browser/electron_permission_manager.h"
#include "shell/browser/web_contents_permission_helper.h"
#include "shell/common/gin_converters/callback_converter.h"
#include "shell/common/gin_converters/content_converter.h"
#include "shell/common/gin_converters/file_path_converter.h"
#include "shell/common/gin_converters/frame_converter.h"
#include "third_party/blink/public/common/features_generated.h"
#include "third_party/blink/public/common/storage_key/storage_key.h"
#include "third_party/blink/public/mojom/file_system_access/file_system_access_manager.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "url/origin.h"

ChromeFileSystemAccessPermissionContext::BlockPathRules::BlockPathRules() =
    default;
ChromeFileSystemAccessPermissionContext::BlockPathRules::~BlockPathRules() =
    default;
ChromeFileSystemAccessPermissionContext::BlockPathRules::BlockPathRules(
    const BlockPathRules& other) = default;
ChromeFileSystemAccessPermissionContext::BlockPathRules&
ChromeFileSystemAccessPermissionContext::BlockPathRules::operator=(
    const BlockPathRules& other) = default;

namespace gin {

template <>
struct Converter<
    ChromeFileSystemAccessPermissionContext::SensitiveEntryResult> {
  static bool FromV8(
      v8::Isolate* isolate,
      v8::Local<v8::Value> val,
      ChromeFileSystemAccessPermissionContext::SensitiveEntryResult* out) {
    std::string type;
    if (!ConvertFromV8(isolate, val, &type))
      return false;
    if (type == "allow")
      *out = ChromeFileSystemAccessPermissionContext::SensitiveEntryResult::
          kAllowed;
    else if (type == "tryAgain")
      *out = ChromeFileSystemAccessPermissionContext::SensitiveEntryResult::
          kTryAgain;
    else if (type == "deny")
      *out =
          ChromeFileSystemAccessPermissionContext::SensitiveEntryResult::kAbort;
    else
      return false;
    return true;
  }
};

}  // namespace gin

namespace {

using BlockType = ChromeFileSystemAccessPermissionContext::BlockType;
using HandleType = content::FileSystemAccessPermissionContext::HandleType;
using AccessTrigger = content::FileSystemAccessPermissionContext::AccessTrigger;
using GrantType = electron::FileSystemAccessPermissionContext::GrantType;
using SensitiveEntryResult =
    ChromeFileSystemAccessPermissionContext::SensitiveEntryResult;
using blink::mojom::PermissionStatus;

// Dictionary keys for the FILE_SYSTEM_LAST_PICKED_DIRECTORY website setting.
// Schema (per origin):
// {
//  ...
//   {
//     "default-id" : { "path" : <path> , "path-type" : <type>}
//     "custom-id-fruit" : { "path" : <path> , "path-type" : <type> }
//     "custom-id-flower" : { "path" : <path> , "path-type" : <type> }
//     ...
//   }
//  ...
// }
const char kDefaultLastPickedDirectoryKey[] = "default-id";
const char kCustomLastPickedDirectoryKey[] = "custom-id";
constexpr std::string_view kPathKey = "path";
constexpr std::string_view kPathTypeKey = "path-type";
constexpr std::string_view kDisplayNameKey = "display-name";
constexpr std::string_view kTimestampKey = "timestamp";

constexpr base::TimeDelta kPermissionRevocationTimeout = base::Seconds(5);

#if BUILDFLAG(IS_WIN)
[[nodiscard]] constexpr bool ContainsInvalidDNSCharacter(
    base::FilePath::StringType hostname) {
  return !std::ranges::all_of(hostname, [](base::FilePath::CharType c) {
    return (c >= L'A' && c <= L'Z') || (c >= L'a' && c <= L'z') ||
           (c >= L'0' && c <= L'9') || (c == L'.') || (c == L'-');
  });
}

// Returns true if `server` is a UNC server name that refers to the local
// machine, a WSL loopback redirector or a hypervisor host-share redirector.
// Copied from Chrome's chrome_file_system_access_permission_context.cc
// (https://chromium-review.googlesource.com/c/chromium/src/+/8424981).
bool IsLocalUNCServer(base::FilePath::StringViewType server) {
  if (server.size() > 1 && server.back() == FILE_PATH_LITERAL('.')) {
    server.remove_suffix(1);
  }
  static constexpr base::FilePath::StringViewType kLocalServers[] = {
      FILE_PATH_LITERAL("localhost"),
      FILE_PATH_LITERAL("wsl.localhost"),
      // Hypervisor host-share redirectors (Parallels, VMware, VirtualBox).
      FILE_PATH_LITERAL("mac"),
      FILE_PATH_LITERAL("psf"),
      FILE_PATH_LITERAL("vmware-host"),
      FILE_PATH_LITERAL(".host"),
      FILE_PATH_LITERAL("vboxsvr"),
      FILE_PATH_LITERAL("vboxsrv"),
  };
  for (const auto& candidate : kLocalServers) {
    if (base::FilePath::CompareEqualIgnoreCase(server, candidate)) {
      return true;
    }
  }
  return false;
}

// Returns true if the path is a Universal Naming Convention (UNC) path pointing
// to a local system path, device namespace, WSL loopback redirector, or
// hypervisor host-share namespace.
bool MaybeIsLocalUNCPath(const base::FilePath& path) {
  if (!path.IsNetwork()) {
    return false;
  }

  const std::vector<base::FilePath::StringType> components =
      path.GetComponents();

  // Check for server name that could represent a local or host system. We only
  // check for a very short list, as it is impossible to cover all different
  // variants on Windows.
  if (components.size() >= 2 &&
      (IsLocalUNCServer(components[1]) ||
       components[1] == FILE_PATH_LITERAL("127.0.0.1") ||
       components[1] == FILE_PATH_LITERAL(".") ||
       components[1] == FILE_PATH_LITERAL("?") ||
       ContainsInvalidDNSCharacter(components[1]))) {
    return true;
  }

  // In case we missed the server name check above, we also check for shares
  // ending with '$' as they represent pre-defined shares, including the local
  // drives.
  for (size_t i = 2; i < components.size(); ++i) {
    if (components[i].back() == L'$') {
      return true;
    }
  }

  return false;
}
#endif  // BUILDFLAG(IS_WIN)

// Returns true if `child_components` is the same as or a descendant of
// `parent_components`, ignoring case differences.
// Copied from Chrome's chrome_file_system_access_permission_context.cc
// (https://chromium-review.googlesource.com/c/chromium/src/+/8739261).
bool IsPathOrDescendantIgnoreCase(
    const std::vector<base::FilePath::StringType>& parent_components,
    const std::vector<base::FilePath::StringType>& child_components) {
  if (parent_components.empty() ||
      parent_components.size() > child_components.size()) {
    return false;
  }

  return std::equal(parent_components.begin(), parent_components.end(),
                    child_components.begin(),
                    base::FilePath::CompareEqualIgnoreCase);
}

// Returns true if `parent_components` is a strict parent of
// `child_components`, ignoring case differences.
bool IsParentIgnoreCase(
    const std::vector<base::FilePath::StringType>& parent_components,
    const std::vector<base::FilePath::StringType>& child_components) {
  return parent_components.size() < child_components.size() &&
         IsPathOrDescendantIgnoreCase(parent_components, child_components);
}

// Checks if write access (`kSave` or `kProgrammaticWrite`) to `path` should be
// blocked by a `*/.git` rule rooted at `git_dir`.
//
// Creating or overwriting the `.git` entry itself (directory or gitfile
// pointer) is always blocked, as are configuration, hook, submodule, worktree,
// `commondir`, and `objects/info` paths that control what Git executes. A
// narrow allowlist of repository data, ref, and index paths under an existing
// `.git` directory remains writable so web-based Git clients (e.g.
// isomorphic-git) continue to work.
bool ShouldBlockAccessToGitPath(const base::FilePath& git_dir,
                                const base::FilePath& path,
                                HandleType handle_type) {
  base::FilePath relative_path;
  if (!git_dir.AppendRelativePath(path, &relative_path) ||
      relative_path.ReferencesParent()) {
    return true;
  }

  const std::vector<base::FilePath::StringType> rel_components =
      relative_path.GetComponents();
  // `FilePath(".").GetComponents()` is empty when `path` is `<repo>/.git/.`.
  if (rel_components.empty()) {
    return true;
  }

  for (const auto& component : rel_components) {
    if (component == base::FilePath::kCurrentDirectory ||
        base::FilePath::CompareEqualIgnoreCase(component,
                                               FILE_PATH_LITERAL(".git"))) {
      return true;
    }
  }

  // Subtrees under `.git` whose contents hold repository data, refs, or
  // reflogs rather than executable hooks or configuration.
  static constexpr base::FilePath::StringViewType kAllowedGitDirectories[] = {
      FILE_PATH_LITERAL("objects"),
      FILE_PATH_LITERAL("refs"),
      FILE_PATH_LITERAL("reftable"),
      FILE_PATH_LITERAL("logs"),
  };
  for (const auto& allowed_dir : kAllowedGitDirectories) {
    if (base::FilePath::CompareEqualIgnoreCase(rel_components[0],
                                               allowed_dir)) {
      if (rel_components.size() == 1) {
        return handle_type != HandleType::kDirectory;
      }
      // Block `.git/objects/info` (such as `alternates` and `http-alternates`),
      // which can redirect object lookups outside the repository.
      if (allowed_dir == FILE_PATH_LITERAL("objects") &&
          base::FilePath::CompareEqualIgnoreCase(rel_components[1],
                                                 FILE_PATH_LITERAL("info"))) {
        return true;
      }
      return false;
    }
  }

  // Top-level files (and atomic lock/staging files) directly under `.git` that
  // web-based Git clients (e.g. isomorphic-git) update during normal staging,
  // commit, checkout, branch, fetch, and merge workflows. These files are safe
  // to allow because Git parses them strictly as binary index entries, hex
  // object IDs, `ref:` targets, or plain-text commit messages; unlike `config`,
  // `hooks/*`, `commondir`, `gitdir`, or `objects/info/alternates`, they cannot
  // configure external commands or redirect Git's repository/object lookup.
  if (rel_components.size() == 1 && handle_type == HandleType::kFile) {
    static constexpr base::FilePath::StringViewType kAllowedGitFiles[] = {
        // Staging area updated by `add`, `checkout`, and `reset`.
        FILE_PATH_LITERAL("index"),
        FILE_PATH_LITERAL("index.lock"),
        // Compacted ref table (`<oid> <refname>`) updated by `fetch` / `gc`.
        FILE_PATH_LITERAL("packed-refs"),
        FILE_PATH_LITERAL("packed-refs.lock"),
        FILE_PATH_LITERAL("packed-refs.new"),
        // Shallow-clone commit boundary OIDs updated by shallow `fetch`.
        FILE_PATH_LITERAL("shallow"),
        FILE_PATH_LITERAL("shallow.lock"),
        // Current branch symref / commit OID and pseudorefs updated by
        // `commit`, `checkout`, `fetch`, `merge`, `cherry-pick`, and `revert`.
        FILE_PATH_LITERAL("HEAD"),
        FILE_PATH_LITERAL("HEAD.lock"),
        FILE_PATH_LITERAL("ORIG_HEAD"),
        FILE_PATH_LITERAL("ORIG_HEAD.lock"),
        FILE_PATH_LITERAL("FETCH_HEAD"),
        FILE_PATH_LITERAL("MERGE_HEAD"),
        FILE_PATH_LITERAL("CHERRY_PICK_HEAD"),
        FILE_PATH_LITERAL("REVERT_HEAD"),
        // Plain-text commit/merge message and mode state (`no-ff`).
        FILE_PATH_LITERAL("MERGE_MSG"),
        FILE_PATH_LITERAL("MERGE_MODE"),
        FILE_PATH_LITERAL("COMMIT_EDITMSG"),
    };
    for (const auto& allowed_file : kAllowedGitFiles) {
      if (base::FilePath::CompareEqualIgnoreCase(rel_components[0],
                                                 allowed_file)) {
        return false;
      }
    }
  }

  return true;
}

// If `path` is a hidden dot-file or dot-directory (`.*`) directly under
// `home_dir` (or a descendant of one), returns that direct child path under
// `home_dir`. Otherwise returns an empty `base::FilePath`.
// Copied from Chrome's chrome_file_system_access_permission_context.cc
base::FilePath GetBlockedHomeDotPath(const base::FilePath& path,
                                     const base::FilePath& home_dir) {
  base::FilePath relative_path;
  if (!home_dir.empty() && home_dir.AppendRelativePath(path, &relative_path)) {
    std::vector<base::FilePath::StringType> relative_components =
        relative_path.GetComponents();
    if (!relative_components.empty()) {
      const auto& direct_child_name = relative_components[0];
      if (direct_child_name.starts_with(FILE_PATH_LITERAL('.')) &&
          direct_child_name != base::FilePath::kCurrentDirectory &&
          direct_child_name != base::FilePath::kParentDirectory) {
        return home_dir.Append(direct_child_name);
      }
    }
  }
  return base::FilePath();
}

bool ShouldBlockAccessToPath(
    base::FilePath path,
    HandleType handle_type,
    AccessTrigger access_trigger,
    std::vector<ChromeFileSystemAccessPermissionContext::BlockPathRule>
        extra_rules,
    ChromeFileSystemAccessPermissionContext::BlockPathRules block_path_rules) {
  DCHECK(!path.empty());
  DCHECK(path.IsAbsolute());

  path = ChromeFileSystemAccessPermissionContext::NormalizeFilePathForBlocklist(
      path, /*should_normalize_file_path=*/true);
  for (auto& rule : extra_rules) {
    rule.path =
        ChromeFileSystemAccessPermissionContext::NormalizeFilePathForBlocklist(
            rule.path, /*should_normalize_file_path=*/true);
  }

#if BUILDFLAG(IS_WIN)
  // On Windows, local UNC paths are rejected, as UNC path can be written in a
  // way that can bypass the blocklist.
  if (MaybeIsLocalUNCPath(path)) {
    return true;
  }
#endif

  const std::vector<base::FilePath::StringType> path_components =
      path.GetComponents();
  base::FilePath nearest_ancestor;
  std::vector<base::FilePath::StringType> nearest_ancestor_components;
  BlockType nearest_ancestor_block_type = BlockType::kDontBlockChildren;
  auto should_block_with_rule = [&](const base::FilePath& block_path,
                                    BlockType block_type) -> bool {
    // kBlockWrite rules only apply to operations that write: the save
    // file picker and programmatic writes such as createWritable() or
    // getFileHandle()/getDirectoryHandle() with {create: true}.
    if (block_type == BlockType::kBlockWrite &&
        access_trigger != AccessTrigger::kSave &&
        access_trigger != AccessTrigger::kProgrammaticWrite) {
      return false;
    }

    // The */.git kBlockWrite rule blocks the .git entry itself and everything
    // under it except an allowlist of repository data, ref, and index paths.
    // Matches Chrome's ShouldBlockAccessToPath().
    if (block_type == BlockType::kBlockWrite &&
        base::FilePath::CompareEqualIgnoreCase(block_path.BaseName().value(),
                                               FILE_PATH_LITERAL(".git"))) {
      return ShouldBlockAccessToGitPath(block_path, path, handle_type);
    }

    std::vector<base::FilePath::StringType> block_components =
        block_path.GetComponents();
    if (IsPathOrDescendantIgnoreCase(path_components, block_components)) {
      VLOG(1) << "Blocking access to " << path << " because it is a parent of "
              << block_path;
      return true;
    }

    if (IsParentIgnoreCase(block_components, path_components) &&
        (nearest_ancestor.empty() ||
         IsParentIgnoreCase(nearest_ancestor_components, block_components))) {
      nearest_ancestor = block_path;
      nearest_ancestor_components = std::move(block_components);
      nearest_ancestor_block_type = block_type;
    }
    return false;
  };

  for (const auto* block_rules_ptr :
       {&extra_rules, &block_path_rules.block_path_rules_}) {
    for (const auto& block : *block_rules_ptr) {
      if (should_block_with_rule(block.path, block.type)) {
        return true;
      }
    }
  }

  // Block hidden dot-files and dot-directories (`.*`) directly under the home
  // directory (and all of their descendants), while allowing dotfiles inside
  // normal subdirectories of the home directory, see crbug.com/578803790.
  // Matches Chrome's ShouldBlockAccessToPath(). Electron does not support
  // ChromeOS multi-user profiles, so the normalized `base::DIR_HOME` captured
  // in `block_path_rules.home_path_` is always the home directory.
  if (base::FeatureList::IsEnabled(
          features::kFileSystemAccessBlockHomeDotFiles)) {
    base::FilePath blocked_dot_path =
        GetBlockedHomeDotPath(path, block_path_rules.home_path_);
    if (!blocked_dot_path.empty() &&
        should_block_with_rule(blocked_dot_path,
                               BlockType::kBlockAllChildren)) {
      return true;
    }
  }

  // Checks if the path components contain the components of the suffix rule.
  // For example, if the rule is `.git/hooks`, it will block paths like
  // `/foo/bar/.git/hooks`. The `std::search` identifies the matching subrange
  // using case-insensitive comparison and constructs a `current_path` from the
  // root up to the end of the matched subrange (e.g., `/foo/bar/.git/hooks`).
  // This path is then evaluated against the regular block rules. Matches
  // Chrome's ShouldBlockAccessToPath().
  for (const auto& rule : block_path_rules.suffix_block_path_rules_) {
    const std::vector<base::FilePath::StringType> rule_components =
        base::FilePath(rule.path).GetComponents();
    if (rule_components.empty()) {
      continue;
    }

    auto it = path_components.begin();
    while (true) {
      it = std::search(it, path_components.end(), rule_components.begin(),
                       rule_components.end(),
                       base::FilePath::CompareEqualIgnoreCase);
      if (it == path_components.end()) {
        break;
      }

      base::FilePath current_path = base::FilePath(path_components[0]);
      for (auto path_it = path_components.begin() + 1;
           path_it != it + rule_components.size(); ++path_it) {
        current_path = current_path.Append(*path_it);
      }

      if (should_block_with_rule(current_path, rule.type)) {
        return true;
      }

      ++it;
    }
  }

  // The path we're checking is not in a potentially blocked directory, or the
  // nearest ancestor does not block access to its children. Grant access.
  if (nearest_ancestor.empty() ||
      nearest_ancestor_block_type == BlockType::kDontBlockChildren) {
    VLOG(1) << "Not blocking access to " << path << " because it is inside "
            << nearest_ancestor << " and it's kDontBlockChildren";
    return false;
  }

  // The path we're checking is a file, and the nearest ancestor only blocks
  // access to directories. Grant access.
  if (handle_type == HandleType::kFile &&
      nearest_ancestor_block_type == BlockType::kBlockNestedDirectories) {
    VLOG(1) << "Not blocking access to " << path << " because it is inside "
            << nearest_ancestor << " and it's kBlockNestedDirectories";
    return false;
  }

  // The nearest ancestor blocks access to its children, so block access.
  VLOG(1) << "Blocking access to " << path << " because it is inside "
          << nearest_ancestor << " and it's kBlockAllChildren";
  return true;
}

std::string GenerateLastPickedDirectoryKey(const std::string& id) {
  return id.empty() ? kDefaultLastPickedDirectoryKey
                    : base::StrCat({kCustomLastPickedDirectoryKey, "-", id});
}

std::string StringOrEmpty(const std::string* s) {
  return s ? *s : std::string();
}

}  // namespace

namespace electron {

class FileSystemAccessPermissionContext::PermissionGrantImpl
    : public content::FileSystemAccessPermissionGrant {
 public:
  PermissionGrantImpl(base::WeakPtr<FileSystemAccessPermissionContext> context,
                      const url::Origin& origin,
                      const content::PathInfo& path_info,
                      HandleType handle_type,
                      GrantType type,
                      AccessTrigger access_trigger)
      : context_{std::move(context)},
        origin_{origin},
        handle_type_{handle_type},
        type_{type},
        path_info_{path_info} {}

  // FileSystemAccessPermissionGrant:
  PermissionStatus GetStatus() override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

    auto* permission_manager =
        static_cast<electron::ElectronPermissionManager*>(
            context_->browser_context()->GetPermissionControllerDelegate());
    if (permission_manager && permission_manager->HasPermissionCheckHandler()) {
      base::DictValue details;
      details.Set("filePath", base::FilePathToValue(path_info_.path));
      details.Set("isDirectory", handle_type_ == HandleType::kDirectory);
      details.Set("fileAccessType",
                  type_ == GrantType::kWrite ? "writable" : "readable");

      bool granted = permission_manager->CheckPermissionWithDetails(
          ElectronPermissionType::kFileSystem, nullptr, origin_.GetURL(),
          std::move(details));
      return granted ? PermissionStatus::GRANTED : PermissionStatus::DENIED;
    }

    return status_;
  }

  PermissionStatus GetActivePermissionStatus() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return status_;
  }

  base::FilePath GetPath() override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return path_info_.path;
  }

  std::string GetDisplayName() override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return path_info_.display_name;
  }

  // Validates that the requesting frame is authorized to access the File System
  // Access API before checking or granting permissions.
  //
  // Returns a failure outcome if `rfh` is null, embedded within a fenced frame,
  // or executing in a cross-origin or third-party context. Returns base::ok()
  // when the frame context is authorized.
  base::expected<void, PermissionRequestOutcome> ValidateRequestingFrame(
      content::RenderFrameHost* rfh) {
    if (!rfh) {
      return base::unexpected(PermissionRequestOutcome::kInvalidFrame);
    }

    // Fenced frames must not access local file system data or prompt the user.
    if (rfh->IsNestedWithinFencedFrame()) {
      return base::unexpected(PermissionRequestOutcome::kInvalidFrame);
    }

    // Reject third-party iframes and partitioned contexts before checking
    // existing grants. This prevents cross-origin frames from inheriting or
    // upgrading permissions granted to the top-level origin.
    const url::Origin embedding_origin =
        rfh->GetMainFrame()->GetLastCommittedOrigin();
    if (embedding_origin != origin_ ||
        rfh->GetStorageKey().IsThirdPartyContext()) {
      return base::unexpected(PermissionRequestOutcome::kThirdPartyContext);
    }

    return base::ok();
  }

  void RequestPermission(
      content::GlobalRenderFrameHostId frame_id,
      UserActivationState user_activation_state,
      base::OnceCallback<void(PermissionRequestOutcome)> callback) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

    content::RenderFrameHost* rfh = content::RenderFrameHost::FromID(frame_id);

    // Validate the security context of the calling frame before evaluating
    // grants. Cross-origin frames must be rejected even if the target origin
    // already holds an active or persisted grant.
    if (auto validation_result = ValidateRequestingFrame(rfh);
        !validation_result.has_value()) {
      std::move(callback).Run(validation_result.error());
      return;
    }

    // Check if a permission request has already been processed previously. This
    // check is done first because we don't want to reset the status of a
    // permission if it has already been granted.
    if (GetActivePermissionStatus() != PermissionStatus::ASK || !context_) {
      if (GetActivePermissionStatus() == PermissionStatus::GRANTED) {
        SetStatus(PermissionStatus::GRANTED);
      }
      std::move(callback).Run(PermissionRequestOutcome::kRequestAborted);
      return;
    }

    // Verify prerequisites for prompting the user. Inactive documents in
    // BackForwardCache or prerendering cannot present dialogs; evict or cancel
    // them to prevent inconsistent UI state.
    if (rfh->IsInactiveAndDisallowActivation(
            content::DisallowActivationReasonId::
                kFileSystemAccessPermissionRequest)) {
      std::move(callback).Run(PermissionRequestOutcome::kInvalidFrame);
      return;
    }

    // Prevent background permission dialog spam by requiring a user gesture.
    if (user_activation_state == UserActivationState::kRequired &&
        !rfh->HasTransientUserActivation()) {
      // No permission prompts without user activation.
      std::move(callback).Run(PermissionRequestOutcome::kNoUserActivation);
      return;
    }

    if (content::WebContents::FromRenderFrameHost(rfh) == nullptr) {
      std::move(callback).Run(PermissionRequestOutcome::kInvalidFrame);
      return;
    }

    auto origin = rfh->GetLastCommittedOrigin().GetURL();

    auto* permission_manager =
        static_cast<electron::ElectronPermissionManager*>(
            context_->browser_context()->GetPermissionControllerDelegate());
    if (!permission_manager) {
      std::move(callback).Run(PermissionRequestOutcome::kRequestAborted);
      return;
    }

    base::DictValue details;
    details.Set("filePath", base::FilePathToValue(path_info_.path));
    details.Set("isDirectory", handle_type_ == HandleType::kDirectory);
    details.Set("fileAccessType",
                type_ == GrantType::kWrite ? "writable" : "readable");

    permission_manager->RequestPermissionWithDetails(
        ElectronPermissionType::kFileSystem, rfh, origin,
        rfh->HasTransientUserActivation(), std::move(details),
        base::BindOnce(&PermissionGrantImpl::OnPermissionRequestResult, this,
                       std::move(callback)));
  }

  const url::Origin& origin() const {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return origin_;
  }

  HandleType handle_type() const {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return handle_type_;
  }

  GrantType type() const {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    return type_;
  }

  void SetStatus(PermissionStatus new_status) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

    auto permission_changed = status_ != new_status;
    status_ = new_status;

    if (permission_changed) {
      NotifyPermissionStatusChanged();
    }
  }

  // Updates the in-memory permission grant for the `new_path` in the `grants`
  // map using the same grant from the `old_path`, and removes the grant entry
  // for the `old_path`.
  // If `allow_overwrite` is true, this will replace any pre-existing grant at
  // `new_path`.
  static void UpdateGrantPath(
      std::map<base::FilePath, PermissionGrantImpl*>& grants,
      const content::PathInfo& old_path,
      const content::PathInfo& new_path,
      bool allow_overwrite) {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    auto old_path_it =
        std::ranges::find_if(grants, [&old_path](const auto& entry) {
          return entry.first == old_path.path;
        });

    if (old_path_it == grants.end()) {
      return;
    }

    DCHECK_EQ(old_path_it->second->GetActivePermissionStatus(),
              PermissionStatus::GRANTED);

    auto* const grant_to_move = old_path_it->second;

    // See https://chromium-review.googlesource.com/4803165
    if (allow_overwrite) {
      auto new_path_it = grants.find(new_path.path);
      if (new_path_it != grants.end() && new_path_it->second != grant_to_move) {
        new_path_it->second->SetStatus(PermissionStatus::DENIED);
      }
    }

    grant_to_move->SetPath(new_path);

    grants.erase(old_path_it);
    if (allow_overwrite) {
      grants.insert_or_assign(new_path.path, grant_to_move);
    } else {
      grants.emplace(new_path.path, grant_to_move);
    }
  }

  // Calls `update` on the grant at `path` in `grants`, if present, and returns
  // whether it called `update`.
  static bool UpdateGrant(
      std::map<base::FilePath, PermissionGrantImpl*>& grants,
      const base::FilePath& path,
      base::FunctionRef<void(const base::FilePath&, PermissionGrantImpl&)>
          update) {
    auto it = grants.find(path);
    if (it == grants.end() || !it->second) {
      return false;
    }
    // Keep the grant alive while `update` runs, since an observer may
    // release its last reference.
    scoped_refptr<PermissionGrantImpl> grant(it->second);
    update(path, *grant);
    return true;
  }

  // Calls `update` on each grant in `grants` whose path satisfies `predicate`,
  // and returns whether it called `update`. `update` may notify observers, and
  // an observer may release or replace any grant, which erases its entry from
  // `grants`. So this collects the matching paths first and looks each one up
  // again, instead of holding an iterator into `grants` across `update`.
  // Looking up by path also skips a replaced grant, which must stay `DENIED`.
  static bool UpdateGrants(
      std::map<base::FilePath, PermissionGrantImpl*>& grants,
      base::FunctionRef<bool(const base::FilePath&)> predicate,
      base::FunctionRef<void(const base::FilePath&, PermissionGrantImpl&)>
          update) {
    std::vector<base::FilePath> paths;
    for (const auto& [path, grant] : grants) {
      if (grant && predicate(path)) {
        paths.push_back(path);
      }
    }
    bool updated = false;
    for (const base::FilePath& path : paths) {
      if (UpdateGrant(grants, path, update)) {
        updated = true;
      }
    }
    return updated;
  }

  // Downgrades the in-memory read permission grant for the `path` if it exist
  // in `grants`. This is different from
  // ChromeFileSystemAccessPermissionContext::RevokeGrant in that this method
  // does not reset the persisted permission state.
  static void DowngradeReadGrantInMemory(
      std::map<base::FilePath, PermissionGrantImpl*>& grants,
      const content::PathInfo& path) {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);

    auto entry_it = std::ranges::find_if(grants, [&path](const auto& entry) {
      return entry.first == path.path;
    });
    if (entry_it == grants.end()) {
      return;
    }

    DCHECK_EQ(entry_it->second->GetActivePermissionStatus(),
              PermissionStatus::GRANTED);
    auto* const grant_impl = entry_it->second;
    grant_impl->SetStatus(PermissionStatus::DENIED);
  }

 protected:
  ~PermissionGrantImpl() override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (context_) {
      context_->PermissionGrantDestroyed(this);
    }
  }

 private:
  void OnPermissionRequestResult(
      base::OnceCallback<void(PermissionRequestOutcome)> callback,
      content::PermissionResult result) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

    if (result.status == blink::mojom::PermissionStatus::GRANTED) {
      SetStatus(PermissionStatus::GRANTED);
      std::move(callback).Run(PermissionRequestOutcome::kUserGranted);
    } else {
      SetStatus(PermissionStatus::DENIED);
      std::move(callback).Run(PermissionRequestOutcome::kUserDenied);
    }
  }

  void SetPath(const content::PathInfo& new_path) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

    if (path_info_ == new_path)
      return;

    path_info_ = new_path;
    NotifyPermissionStatusChanged();
  }

  SEQUENCE_CHECKER(sequence_checker_);

  base::WeakPtr<FileSystemAccessPermissionContext> const context_;
  const url::Origin origin_;
  const HandleType handle_type_;
  const GrantType type_;
  content::PathInfo path_info_;

  // This member should only be updated via SetStatus().
  PermissionStatus status_ = PermissionStatus::ASK;
};

struct FileSystemAccessPermissionContext::OriginState {
  std::unique_ptr<base::RetainingOneShotTimer> cleanup_timer;
  // Raw pointers, owned collectively by all the handles that reference this
  // grant. When last reference goes away this state is cleared as well by
  // PermissionGrantDestroyed().
  std::map<base::FilePath, PermissionGrantImpl*> read_grants;
  std::map<base::FilePath, PermissionGrantImpl*> write_grants;

  // Stores paths whose read grants have been downgraded to ASK after a
  // remove() call and are eligible for restoration.
  std::set<base::FilePath> downgraded_read_paths;
};

FileSystemAccessPermissionContext::FileSystemAccessPermissionContext(
    content::BrowserContext* browser_context,
    const base::Clock* clock)
    : browser_context_(browser_context), clock_(clock) {
  DETACH_FROM_SEQUENCE(sequence_checker_);
  ResetBlockPaths();
}

FileSystemAccessPermissionContext::~FileSystemAccessPermissionContext() =
    default;

void FileSystemAccessPermissionContext::ResetBlockPaths() {
  is_block_path_rules_init_complete_ = false;
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(
          &ChromeFileSystemAccessPermissionContext::GenerateBlockPaths, true),
      base::BindOnce(&FileSystemAccessPermissionContext::UpdateBlockPaths,
                     weak_factory_.GetWeakPtr()));
}

void FileSystemAccessPermissionContext::UpdateBlockPaths(
    std::unique_ptr<ChromeFileSystemAccessPermissionContext::BlockPathRules>
        block_path_rules) {
  block_path_rules_ = std::move(block_path_rules);
  is_block_path_rules_init_complete_ = true;
  block_rules_check_callbacks_.Notify(*block_path_rules_.get());
}

scoped_refptr<content::FileSystemAccessPermissionGrant>
FileSystemAccessPermissionContext::GetReadPermissionGrant(
    const url::Origin& origin,
    const content::PathInfo& path_info,
    HandleType handle_type,
    AccessTrigger access_trigger) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  // operator[] might insert a new OriginState in |active_permissions_map_|,
  // but that is exactly what we want.
  auto& origin_state = active_permissions_map_[origin];
  auto*& existing_grant = origin_state.read_grants[path_info.path];
  scoped_refptr<PermissionGrantImpl> grant;

  if (existing_grant && existing_grant->handle_type() != handle_type) {
    // |path| changed from being a directory to being a file or vice versa,
    // don't just re-use the existing grant but revoke the old grant before
    // creating a new grant.
    existing_grant->SetStatus(PermissionStatus::DENIED);
    existing_grant = nullptr;
  }

  bool creating_new_grant = !existing_grant;
  if (creating_new_grant) {
    grant = base::MakeRefCounted<PermissionGrantImpl>(
        weak_factory_.GetWeakPtr(), origin, path_info, handle_type,
        GrantType::kRead, access_trigger);
    existing_grant = grant.get();
  } else {
    grant = existing_grant;
  }

  // If a parent directory is already readable this new grant should also be
  // readable.
  if (creating_new_grant &&
      AncestorHasActivePermission(origin, path_info.path, GrantType::kRead)) {
    grant->SetStatus(PermissionStatus::GRANTED);
  } else {
    switch (access_trigger) {
      case AccessTrigger::kOpen:
      case AccessTrigger::kSave:
        // Open and Save dialog only grant read access for individual files.
        if (handle_type == HandleType::kDirectory) {
          break;
        }
        [[fallthrough]];
      case AccessTrigger::kDragAndDrop:
        // Drag&drop grants read access for all handles.
        grant->SetStatus(PermissionStatus::GRANTED);
        break;
      case AccessTrigger::kLoadFromStorage:
      case AccessTrigger::kProgrammaticRead:
      case AccessTrigger::kProgrammaticWrite:
        break;
    }
  }

  return grant;
}

scoped_refptr<content::FileSystemAccessPermissionGrant>
FileSystemAccessPermissionContext::GetWritePermissionGrant(
    const url::Origin& origin,
    const content::PathInfo& path_info,
    HandleType handle_type,
    AccessTrigger access_trigger) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  // operator[] might insert a new OriginState in |active_permissions_map_|,
  // but that is exactly what we want.
  auto& origin_state = active_permissions_map_[origin];
  auto*& existing_grant = origin_state.write_grants[path_info.path];
  scoped_refptr<PermissionGrantImpl> grant;

  if (existing_grant && existing_grant->handle_type() != handle_type) {
    // |path| changed from being a directory to being a file or vice versa,
    // don't just re-use the existing grant but revoke the old grant before
    // creating a new grant.
    existing_grant->SetStatus(PermissionStatus::DENIED);
    existing_grant = nullptr;
  }

  bool creating_new_grant = !existing_grant;
  if (creating_new_grant) {
    grant = base::MakeRefCounted<PermissionGrantImpl>(
        weak_factory_.GetWeakPtr(), origin, path_info, handle_type,
        GrantType::kWrite, access_trigger);
    existing_grant = grant.get();
  } else {
    grant = existing_grant;
  }

  // If a parent directory is already writable this new grant should also be
  // writable.
  if (creating_new_grant &&
      AncestorHasActivePermission(origin, path_info.path, GrantType::kWrite)) {
    grant->SetStatus(PermissionStatus::GRANTED);
  } else {
    switch (access_trigger) {
      case AccessTrigger::kSave:
        // Only automatically grant write access for save dialogs.
        grant->SetStatus(PermissionStatus::GRANTED);
        break;
      case AccessTrigger::kOpen:
      case AccessTrigger::kDragAndDrop:
      case AccessTrigger::kLoadFromStorage:
      case AccessTrigger::kProgrammaticRead:
      case AccessTrigger::kProgrammaticWrite:
        break;
    }
  }

  return grant;
}

bool FileSystemAccessPermissionContext::IsFileTypeDangerous(
    const base::FilePath& path) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return false;
}

base::expected<void, std::string>
FileSystemAccessPermissionContext::CanShowFilePicker(
    content::RenderFrameHost* rfh) {
  return base::ok();
}

bool FileSystemAccessPermissionContext::CanObtainReadPermission(
    const url::Origin& origin) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return true;
}

bool FileSystemAccessPermissionContext::CanObtainWritePermission(
    const url::Origin& origin) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  return true;
}

void FileSystemAccessPermissionContext::ConfirmSensitiveEntryAccess(
    const url::Origin& origin,
    const content::PathInfo& path_info,
    HandleType handle_type,
    AccessTrigger access_trigger,
    content::GlobalRenderFrameHostId frame_id,
    base::OnceCallback<void(SensitiveEntryResult)> callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  // Every request is checked and, if needed, confirmed with the app on its
  // own, so the app sees each requesting origin/frame and one requester's
  // answer is never applied to another's.
  const int request_id = next_restricted_path_request_id_++;
  restricted_path_callbacks_.emplace(request_id, std::move(callback));
  auto after_blocklist_check_callback = base::BindOnce(
      &FileSystemAccessPermissionContext::DidCheckPathAgainstBlocklist,
      GetWeakPtr(), request_id, origin, path_info, handle_type, access_trigger,
      frame_id);
  CheckPathAgainstBlocklist(path_info, handle_type, access_trigger,
                            std::move(after_blocklist_check_callback));
}

void FileSystemAccessPermissionContext::CheckShouldBlockAccessToPathAndReply(
    base::FilePath path,
    HandleType handle_type,
    AccessTrigger access_trigger,
    std::vector<ChromeFileSystemAccessPermissionContext::BlockPathRule>
        extra_rules,
    base::OnceCallback<void(bool)> callback,
    ChromeFileSystemAccessPermissionContext::BlockPathRules block_path_rules) {
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&ShouldBlockAccessToPath, std::move(path), handle_type,
                     access_trigger, std::move(extra_rules),
                     std::move(block_path_rules)),
      std::move(callback));
}

void FileSystemAccessPermissionContext::CheckPathAgainstBlocklist(
    const content::PathInfo& path_info,
    HandleType handle_type,
    AccessTrigger access_trigger,
    base::OnceCallback<void(bool)> callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  // TODO(crbug.com/40101272): Figure out what external paths should be
  // blocked. We could resolve the external path to a local path, and check for
  // blocked directories based on that, but that doesn't work well. Instead we
  // should have a separate Chrome OS only code path to block for example the
  // root of certain external file systems.
  if (path_info.type == content::PathType::kExternal) {
    std::move(callback).Run(/*should_block=*/false);
    return;
  }

  // Unlike the DIR_USER_DATA check, this handles the --user-data-dir override.
  // We check for the user data dir in two different ways: directly, via the
  // profile manager, where it exists (it does not in unit tests), and via the
  // profile's directory, assuming the profile dir is a child of the user data
  // dir.
  std::vector<ChromeFileSystemAccessPermissionContext::BlockPathRule>
      extra_rules;
  if (is_block_path_rules_init_complete_) {
    // The rules initialization is completed, we can just post the task to a
    // anonymous blocking traits.
    CheckShouldBlockAccessToPathAndReply(
        path_info.path, handle_type, access_trigger, extra_rules,
        std::move(callback), *block_path_rules_.get());
    return;
  }
  // The check must be performed after the rules initialization is done.
  block_rules_check_subscription_.push_back(block_rules_check_callbacks_.Add(
      base::BindOnce(&FileSystemAccessPermissionContext::
                         CheckShouldBlockAccessToPathAndReply,
                     weak_factory_.GetWeakPtr(), path_info.path, handle_type,
                     access_trigger, extra_rules, std::move(callback))));
}

void FileSystemAccessPermissionContext::PerformAfterWriteChecks(
    std::unique_ptr<content::FileSystemAccessWriteItem> item,
    content::GlobalRenderFrameHostId frame_id,
    base::OnceCallback<void(AfterWriteCheckResult)> callback) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  std::move(callback).Run(AfterWriteCheckResult::kAllow);
}

void FileSystemAccessPermissionContext::RunRestrictedPathCallback(
    int request_id,
    SensitiveEntryResult result) {
  if (auto node = restricted_path_callbacks_.extract(request_id)) {
    std::move(node.mapped()).Run(result);
  }
}

void FileSystemAccessPermissionContext::OnRestrictedPathResult(
    int request_id,
    gin::Arguments* args) {
  SensitiveEntryResult result = SensitiveEntryResult::kAbort;
  args->GetNext(&result);
  RunRestrictedPathCallback(request_id, result);
}

void FileSystemAccessPermissionContext::DidCheckPathAgainstBlocklist(
    int request_id,
    const url::Origin& origin,
    const content::PathInfo& path_info,
    HandleType handle_type,
    AccessTrigger access_trigger,
    content::GlobalRenderFrameHostId frame_id,
    bool should_block) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  if (access_trigger == AccessTrigger::kProgrammaticRead ||
      access_trigger == AccessTrigger::kProgrammaticWrite) {
    auto result = should_block ? SensitiveEntryResult::kAbort
                               : SensitiveEntryResult::kAllowed;
    RunRestrictedPathCallback(request_id, result);
    return;
  }

  if (should_block) {
    gin::WeakCell<api::Session>* session =
        electron::api::Session::FromBrowserContext(browser_context());
    if (session && session->Get()) {
      v8::Isolate* isolate = JavascriptEnvironment::GetIsolate();
      v8::HandleScope scope(isolate);
      content::RenderFrameHost* rfh =
          content::RenderFrameHost::FromID(frame_id);
      v8::Local<v8::Object> details =
          gin::DataObjectBuilder(isolate)
              .Set("origin", origin.GetURL().spec())
              .Set("isDirectory", handle_type == HandleType::kDirectory)
              .Set("path", path_info.path)
              .Set("frame", rfh)
              .Set("webContents",
                   rfh ? content::WebContents::FromRenderFrameHost(rfh)
                       : nullptr)
              .Build();
      session->Get()->Emit(
          "file-system-access-restricted", details,
          base::BindRepeating(
              &FileSystemAccessPermissionContext::OnRestrictedPathResult,
              weak_factory_.GetWeakPtr(), request_id));
    } else {
      RunRestrictedPathCallback(request_id, SensitiveEntryResult::kAbort);
    }
    return;
  }

  RunRestrictedPathCallback(request_id, SensitiveEntryResult::kAllowed);
}

void FileSystemAccessPermissionContext::MaybeEvictEntries(
    base::DictValue& dict) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  std::vector<std::pair<base::Time, std::string>> entries;
  entries.reserve(dict.size());
  for (auto entry : dict) {
    // Don't evict the default ID.
    if (entry.first == kDefaultLastPickedDirectoryKey) {
      continue;
    }
    // If the data is corrupted and `entry.second` is for some reason not a
    // dict, it should be first in line for eviction.
    auto timestamp = base::Time::Min();
    if (entry.second.is_dict()) {
      timestamp = base::ValueToTime(entry.second.GetDict().Find(kTimestampKey))
                      .value_or(base::Time::Min());
    }
    entries.emplace_back(timestamp, entry.first);
  }

  if (entries.size() <= max_ids_per_origin_) {
    return;
  }

  std::ranges::sort(entries);
  size_t entries_to_remove = entries.size() - max_ids_per_origin_;
  for (size_t i = 0; i < entries_to_remove; ++i) {
    bool did_remove_entry = dict.Remove(entries[i].second);
    DCHECK(did_remove_entry);
  }
}

void FileSystemAccessPermissionContext::SetLastPickedDirectory(
    const url::Origin& origin,
    const std::string& id,
    const content::PathInfo& path_info) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  // Create an entry into the nested dictionary.
  base::DictValue entry;
  entry.Set(kPathKey, base::FilePathToValue(path_info.path));
  entry.Set(kPathTypeKey, static_cast<int>(path_info.type));
  entry.Set(kDisplayNameKey, path_info.display_name);
  entry.Set(kTimestampKey, base::TimeToValue(clock_->Now()));

  auto it = id_pathinfo_map_.find(origin);
  if (it != id_pathinfo_map_.end()) {
    base::DictValue& dict = it->second;
    dict.Set(GenerateLastPickedDirectoryKey(id), std::move(entry));
    MaybeEvictEntries(dict);
  } else {
    base::DictValue dict;
    dict.Set(GenerateLastPickedDirectoryKey(id), std::move(entry));
    MaybeEvictEntries(dict);
    id_pathinfo_map_.try_emplace(origin, std::move(dict));
  }
}

content::PathInfo FileSystemAccessPermissionContext::GetLastPickedDirectory(
    const url::Origin& origin,
    const std::string& id) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  auto it = id_pathinfo_map_.find(origin);

  content::PathInfo path_info;
  if (it == id_pathinfo_map_.end()) {
    return path_info;
  }

  auto* entry = it->second.FindDict(GenerateLastPickedDirectoryKey(id));
  if (!entry) {
    return path_info;
  }

  auto type_int = entry->FindInt(kPathTypeKey)
                      .value_or(static_cast<int>(content::PathType::kLocal));
  path_info.type = type_int == static_cast<int>(content::PathType::kExternal)
                       ? content::PathType::kExternal
                       : content::PathType::kLocal;
  path_info.path =
      base::ValueToFilePath(entry->Find(kPathKey)).value_or(base::FilePath());
  path_info.display_name = StringOrEmpty(entry->FindString(kDisplayNameKey));
  return path_info;
}

base::FilePath FileSystemAccessPermissionContext::GetWellKnownDirectoryPath(
    blink::mojom::WellKnownDirectory directory,
    const url::Origin& origin) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  int key = base::PATH_START;
  switch (directory) {
    case blink::mojom::WellKnownDirectory::kDirDesktop:
      key = base::DIR_USER_DESKTOP;
      break;
    case blink::mojom::WellKnownDirectory::kDirDocuments:
      key = chrome::DIR_USER_DOCUMENTS;
      break;
    case blink::mojom::WellKnownDirectory::kDirDownloads:
      key = chrome::DIR_DEFAULT_DOWNLOADS;
      break;
    case blink::mojom::WellKnownDirectory::kDirMusic:
      key = chrome::DIR_USER_MUSIC;
      break;
    case blink::mojom::WellKnownDirectory::kDirPictures:
      key = chrome::DIR_USER_PICTURES;
      break;
    case blink::mojom::WellKnownDirectory::kDirVideos:
      key = chrome::DIR_USER_VIDEOS;
      break;
  }
  base::FilePath directory_path;
  base::PathService::Get(key, &directory_path);
  return directory_path;
}

std::u16string FileSystemAccessPermissionContext::GetPickerTitle(
    const blink::mojom::FilePickerOptionsPtr& options) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  // TODO(asully): Consider adding custom strings for invocations of the file
  // picker, as well. Returning the empty string will fall back to the platform
  // default for the given picker type.
  std::u16string title;
  switch (options->type_specific_options->which()) {
    case blink::mojom::TypeSpecificFilePickerOptionsUnion::Tag::
        kDirectoryPickerOptions:
      title = l10n_util::GetStringUTF16(
          options->type_specific_options->get_directory_picker_options()
                      ->permission_mode ==
                  blink::mojom::FileSystemAccessPermissionMode::kReadWrite
              ? IDS_FILE_SYSTEM_ACCESS_CHOOSER_OPEN_WRITABLE_DIRECTORY_TITLE
              : IDS_FILE_SYSTEM_ACCESS_CHOOSER_OPEN_READABLE_DIRECTORY_TITLE);
      break;
    default:
      break;
  }
  return title;
}

void FileSystemAccessPermissionContext::NotifyEntryMoved(
    const url::Origin& origin,
    const content::PathInfo& old_path,
    const content::PathInfo& new_path) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  if (old_path == new_path) {
    return;
  }

  // It's possible `new_path` already has existing persistent permission.
  // See crbug.com/423663220.
  bool allow_overwrite = base::FeatureList::IsEnabled(
      features::kFileSystemAccessMoveWithOverwrite);

  auto it = active_permissions_map_.find(origin);
  if (it != active_permissions_map_.end()) {
    PermissionGrantImpl::UpdateGrantPath(it->second.write_grants, old_path,
                                         new_path, allow_overwrite);
    PermissionGrantImpl::UpdateGrantPath(it->second.read_grants, old_path,
                                         new_path, allow_overwrite);
  }

  if (base::FeatureList::IsEnabled(
          blink::features::kFileSystemAccessRevokeReadOnRemove)) {
    MaybeRestoreReadPermission(origin, new_path.path);
  }
}

void FileSystemAccessPermissionContext::NotifyEntryModified(
    const url::Origin& origin,
    const content::PathInfo& path) {
  CHECK(base::FeatureList::IsEnabled(
      blink::features::kFileSystemAccessRevokeReadOnRemove));
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  MaybeRestoreReadPermission(origin, path.path);
}

void FileSystemAccessPermissionContext::MaybeRestoreReadPermission(
    const url::Origin& origin,
    const base::FilePath& path) {
  auto it = active_permissions_map_.find(origin);
  if (it == active_permissions_map_.end()) {
    return;
  }
  OriginState& origin_state = it->second;

  // Return early if the path was not previously downgraded.
  if (origin_state.downgraded_read_paths.find(path) ==
      origin_state.downgraded_read_paths.end()) {
    return;
  }

  origin_state.downgraded_read_paths.erase(path);

  // Set the grant's status back to GRANTED if it was previously downgraded.
  auto grant_it = origin_state.read_grants.find(path);
  // Exclude the case where the path does not exist in the read_grants map.
  if (grant_it != origin_state.read_grants.end())
    grant_it->second->SetStatus(PermissionStatus::GRANTED);
}

void FileSystemAccessPermissionContext::NotifyEntryRemoved(
    const url::Origin& origin,
    const content::PathInfo& path) {
  CHECK(base::FeatureList::IsEnabled(
      blink::features::kFileSystemAccessRevokeReadOnRemove));
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  if (AncestorHasActivePermission(origin, path.path, GrantType::kRead)) {
    // If `path` has an active read grant inherited from its ancestor, don't
    // downgrade its permission, as it will still get ancestor grant by default.
    return;
  }

  auto it = active_permissions_map_.find(origin);
  if (it != active_permissions_map_.end()) {
    PermissionGrantImpl::DowngradeReadGrantInMemory(it->second.read_grants,
                                                    path);
    // Marks the path as downgraded so that it can be restored later.
    it->second.downgraded_read_paths.insert(path.path);
  }
}

void FileSystemAccessPermissionContext::OnFileCreatedFromShowSaveFilePicker(
    const GURL& file_picker_binding_context,
    const storage::FileSystemURL& url) {}

void FileSystemAccessPermissionContext::CheckPathsAgainstEnterprisePolicy(
    std::vector<content::PathInfo> entries,
    content::GlobalRenderFrameHostId frame_id,
    EntriesAllowedByEnterprisePolicyCallback callback) {
  std::move(callback).Run(std::move(entries));
}

void FileSystemAccessPermissionContext::RevokeActiveGrants(
    const url::Origin& origin,
    const base::FilePath& file_path) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  auto origin_it = active_permissions_map_.find(origin);
  if (origin_it != active_permissions_map_.end()) {
    OriginState& origin_state = origin_it->second;

    auto revoke = [](const base::FilePath&, PermissionGrantImpl& grant) {
      grant.SetStatus(PermissionStatus::ASK);
    };
    if (file_path.empty()) {
      auto all = [](const base::FilePath&) { return true; };
      PermissionGrantImpl::UpdateGrants(origin_state.read_grants, all, revoke);
      PermissionGrantImpl::UpdateGrants(origin_state.write_grants, all, revoke);
    } else {
      PermissionGrantImpl::UpdateGrant(origin_state.read_grants, file_path,
                                       revoke);
      PermissionGrantImpl::UpdateGrant(origin_state.write_grants, file_path,
                                       revoke);
    }
  }
}

bool FileSystemAccessPermissionContext::OriginHasReadAccess(
    const url::Origin& origin) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  auto it = active_permissions_map_.find(origin);
  if (it != active_permissions_map_.end()) {
    return std::ranges::any_of(it->second.read_grants, [&](const auto& grant) {
      return grant.second->GetActivePermissionStatus() ==
             PermissionStatus::GRANTED;
    });
  }

  return false;
}

bool FileSystemAccessPermissionContext::OriginHasWriteAccess(
    const url::Origin& origin) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  auto it = active_permissions_map_.find(origin);
  if (it != active_permissions_map_.end()) {
    return std::ranges::any_of(it->second.write_grants, [&](const auto& grant) {
      return grant.second->GetActivePermissionStatus() ==
             PermissionStatus::GRANTED;
    });
  }

  return false;
}

void FileSystemAccessPermissionContext::NavigatedAwayFromOrigin(
    const url::Origin& origin) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  auto it = active_permissions_map_.find(origin);
  // If we have no permissions for the origin, there is nothing to do.
  if (it == active_permissions_map_.end()) {
    return;
  }

  // Start a timer to possibly clean up permissions for this origin.
  if (!it->second.cleanup_timer) {
    it->second.cleanup_timer = std::make_unique<base::RetainingOneShotTimer>(
        FROM_HERE, kPermissionRevocationTimeout,
        base::BindRepeating(
            &FileSystemAccessPermissionContext::CleanupPermissions,
            base::Unretained(this), origin));
  }
  it->second.cleanup_timer->Reset();
}

void FileSystemAccessPermissionContext::CleanupPermissions(
    const url::Origin& origin) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  // Keep the grants while any top-level document of |origin| is still open in
  // this session.
  for (api::WebContents* api_web_contents :
       api::WebContents::GetWebContentsList()) {
    content::WebContents* web_contents = api_web_contents->web_contents();
    if (web_contents && !web_contents->IsBeingDestroyed() &&
        web_contents->GetBrowserContext() == browser_context() &&
        web_contents->GetPrimaryMainFrame()->GetLastCommittedOrigin() ==
            origin) {
      return;
    }
  }
  RevokeActiveGrants(origin);
}

bool FileSystemAccessPermissionContext::AncestorHasActivePermission(
    const url::Origin& origin,
    const base::FilePath& path,
    GrantType grant_type) const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  auto it = active_permissions_map_.find(origin);
  if (it == active_permissions_map_.end()) {
    return false;
  }
  const auto& relevant_grants = grant_type == GrantType::kWrite
                                    ? it->second.write_grants
                                    : it->second.read_grants;
  if (relevant_grants.empty()) {
    return false;
  }

  // Permissions are inherited from the closest ancestor.
  for (base::FilePath parent = path.DirName(); parent != parent.DirName();
       parent = parent.DirName()) {
    auto i = relevant_grants.find(parent);
    if (i != relevant_grants.end() && i->second &&
        i->second->GetActivePermissionStatus() == PermissionStatus::GRANTED) {
      return true;
    }
  }
  return false;
}

void FileSystemAccessPermissionContext::PermissionGrantDestroyed(
    PermissionGrantImpl* grant) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  auto it = active_permissions_map_.find(grant->origin());
  if (it == active_permissions_map_.end()) {
    return;
  }

  auto& grants = grant->type() == GrantType::kRead ? it->second.read_grants
                                                   : it->second.write_grants;
  auto grant_it = grants.find(grant->GetPath());
  // Any non-denied permission grants should have still been in our grants
  // list. If this invariant is violated we would have permissions that might
  // be granted but won't be visible in any UI because the permission context
  // isn't tracking them anymore.
  if (grant_it == grants.end()) {
    DCHECK_EQ(PermissionStatus::DENIED, grant->GetActivePermissionStatus());
    return;
  }

  // The grant in |grants| for this path might have been replaced with a
  // different grant. Only erase if it actually matches the grant that was
  // destroyed.
  if (grant_it->second == grant) {
    grants.erase(grant_it);
  }
}

base::WeakPtr<FileSystemAccessPermissionContext>
FileSystemAccessPermissionContext::GetWeakPtr() {
  return weak_factory_.GetWeakPtr();
}

}  // namespace electron
