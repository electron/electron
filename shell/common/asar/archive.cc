// Copyright (c) 2014 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/common/asar/archive.h"

#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/logging.h"
#include "base/pickle.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/values.h"
#include "electron/fuses.h"
#include "shell/common/asar/asar_util.h"
#include "shell/common/asar/scoped_temporary_file.h"
#include "shell/common/thread_restrictions.h"

#if BUILDFLAG(IS_WIN)
#include <io.h>
#endif

namespace asar {

namespace {

#if BUILDFLAG(IS_WIN)
const char kSeparators[] = "\\/";
#else
const char kSeparators[] = "/";
#endif

// Upper bound on how many "link" entries may be chained while resolving a
// single path. Legitimate archives only ever produce short link chains (one
// hop per symlinked directory captured at pack time), so this generous limit
// never rejects a valid lookup, while stopping a header whose links form a
// cycle from recursing until the stack is exhausted.
constexpr int kMaxLinkDepth = 40;

const base::DictValue* GetNodeFromPath(std::string_view path,
                                       const base::DictValue& root,
                                       int depth);

// Gets the "files" from "dir".
const base::DictValue* GetFilesNode(const base::DictValue& root,
                                    const base::DictValue& dir,
                                    int depth) {
  // Test for symbol linked directory.
  const std::string* link = dir.FindString("link");
  if (link != nullptr) {
    if (depth >= kMaxLinkDepth)
      return nullptr;
    const base::DictValue* linked_node =
        GetNodeFromPath(*link, root, depth + 1);
    if (!linked_node)
      return nullptr;
    return linked_node->FindDict("files");
  }

  return dir.FindDict("files");
}

// Gets sub-file "name" from "dir".
const base::DictValue* GetChildNode(const base::DictValue& root,
                                    std::string_view name,
                                    const base::DictValue& dir,
                                    int depth) {
  const base::DictValue* files = GetFilesNode(root, dir, depth);
  return files ? files->FindDict(name) : nullptr;
}

// Gets the node of "path" from "root". Walks |path| one component at a time
// as views into the caller's string; nothing is copied. Empty components
// (leading, trailing or doubled separators) are skipped; "." and ".." are
// ordinary names here -- callers pass lexically normalized paths.
const base::DictValue* GetNodeFromPath(std::string_view path,
                                       const base::DictValue& root,
                                       int depth) {
  const base::DictValue* node = &root;
  while (!path.empty()) {
    const size_t delimiter_position = path.find_first_of(kSeparators);
    const std::string_view component = path.substr(0, delimiter_position);
    if (!component.empty()) {
      node = GetChildNode(root, component, *node, depth);
      if (!node)
        return nullptr;
    }
    if (delimiter_position == std::string_view::npos)
      break;
    path.remove_prefix(delimiter_position + 1);
  }
  return node;
}

const base::DictValue* GetNodeFromPath(std::string_view path,
                                       const base::DictValue& root) {
  return GetNodeFromPath(path, root, 0);
}

bool FillFileInfoWithNode(Archive::FileInfo* info,
                          uint32_t header_size,
                          uint64_t file_size,
                          bool load_integrity,
                          const base::DictValue* node) {
  std::optional<int> size = node->FindInt("size");
  if (!size || *size < 0)
    return false;
  info->size = static_cast<uint32_t>(*size);

  if (std::optional<bool> unpacked = node->FindBool("unpacked")) {
    info->unpacked = *unpacked;
    if (info->unpacked) {
      return true;
    }
  }

  const std::string* offset = node->FindString("offset");
  uint64_t relative_offset;
  if (!offset ||
      !base::StringToUint64(std::string_view{*offset}, &relative_offset)) {
    return false;
  }

  // Init() guarantees |file_size| >= |header_size|.
  const uint64_t content_size = file_size - header_size;
  if (relative_offset > content_size ||
      info->size > content_size - relative_offset) {
    return false;
  }
  info->offset = header_size + relative_offset;

  if (std::optional<bool> executable = node->FindBool("executable")) {
    info->executable = *executable;
  }

#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
  if (load_integrity &&
      electron::fuses::IsEmbeddedAsarIntegrityValidationEnabled()) {
    if (const base::DictValue* integrity = node->FindDict("integrity")) {
      const std::string* algorithm = integrity->FindString("algorithm");
      const std::string* hash = integrity->FindString("hash");
      std::optional<int> block_size = integrity->FindInt("blockSize");
      const base::ListValue* blocks = integrity->FindList("blocks");

      if (algorithm && hash && block_size && block_size > 0 && blocks) {
        IntegrityPayload integrity_payload;
        integrity_payload.hash = *hash;
        integrity_payload.block_size =
            static_cast<uint32_t>(block_size.value());
        for (auto& value : *blocks) {
          if (const std::string* block = value.GetIfString()) {
            integrity_payload.blocks.push_back(*block);
          } else {
            LOG(FATAL)
                << "Invalid block integrity value for file in ASAR archive";
          }
        }
        if (*algorithm == "SHA256") {
          integrity_payload.algorithm = HashAlgorithm::kSHA256;
          info->integrity = std::move(integrity_payload);
        }
      }
    }

    if (!info->integrity.has_value()) {
      LOG(FATAL) << "Failed to read integrity for file in ASAR archive";
    }
  }
#endif

  return true;
}

}  // namespace

IntegrityPayload::IntegrityPayload() = default;
IntegrityPayload::~IntegrityPayload() = default;
IntegrityPayload::IntegrityPayload(const IntegrityPayload& other) = default;
IntegrityPayload::IntegrityPayload(IntegrityPayload&& other) = default;
IntegrityPayload& IntegrityPayload::operator=(const IntegrityPayload& other) =
    default;
IntegrityPayload& IntegrityPayload::operator=(IntegrityPayload&& other) =
    default;

Archive::FileInfo::FileInfo() = default;
Archive::FileInfo::~FileInfo() = default;

Archive::Archive(const base::FilePath& path) : path_{path} {
  electron::ScopedAllowBlockingForElectron allow_blocking;
  file_.Initialize(path_, base::File::FLAG_OPEN | base::File::FLAG_READ);
#if BUILDFLAG(IS_WIN)
  fd_ = _open_osfhandle(reinterpret_cast<intptr_t>(file_.GetPlatformFile()), 0);
#elif BUILDFLAG(IS_POSIX)
  fd_ = file_.GetPlatformFile();
#endif
}

Archive::~Archive() {
#if BUILDFLAG(IS_WIN)
  if (fd_ != -1) {
    _close(fd_);
    // Don't close the handle since we already closed the fd.
    file_.TakePlatformFile();
  }
#endif
  electron::ScopedAllowBlockingForElectron allow_blocking;
  file_.Close();
}

bool Archive::Init() {
  // Should only be initialized once
  CHECK(!initialized_);
  initialized_ = true;

  if (!file_.IsValid()) {
    if (file_.error_details() != base::File::FILE_ERROR_NOT_FOUND) {
      LOG(WARNING) << "Opening " << path_.value() << ": "
                   << base::File::ErrorToString(file_.error_details());
    }
    return false;
  }

  std::vector<uint8_t> buf;

  buf.resize(8);
  {
    electron::ScopedAllowBlockingForElectron allow_blocking;
    if (!file_.ReadAtCurrentPosAndCheck(buf)) {
      PLOG(ERROR) << "Failed to read header size from " << path_.value();
      return false;
    }
  }

  uint32_t size;
  if (!base::PickleIterator(base::Pickle::WithData(buf)).ReadUInt32(&size)) {
    LOG(ERROR) << "Failed to parse header size from " << path_.value();
    return false;
  }

  int64_t file_length;
  {
    electron::ScopedAllowBlockingForElectron allow_blocking;
    file_length = file_.GetLength();
  }
  if (file_length < 0 || static_cast<uint64_t>(file_length) < buf.size() ||
      size > static_cast<uint64_t>(file_length) - buf.size()) {
    LOG(ERROR) << "Header size exceeds archive size in " << path_.value();
    return false;
  }
  file_size_ = static_cast<uint64_t>(file_length);

  buf.resize(size);
  {
    electron::ScopedAllowBlockingForElectron allow_blocking;
    if (!file_.ReadAtCurrentPosAndCheck(buf)) {
      PLOG(ERROR) << "Failed to read header from " << path_.value();
      return false;
    }
  }

  std::string header;
  if (!base::PickleIterator(base::Pickle::WithData(buf)).ReadString(&header)) {
    LOG(ERROR) << "Failed to parse header from " << path_.value();
    return false;
  }

#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
  // Validate header signature if required and possible
  if (electron::fuses::IsEmbeddedAsarIntegrityValidationEnabled() &&
      RelativePath().has_value()) {
    std::optional<IntegrityPayload> integrity = HeaderIntegrity();
    if (!integrity.has_value()) {
      LOG(FATAL) << "Failed to get integrity for validatable asar archive: "
                 << RelativePath().value();
    }

    // Currently we only support the sha256 algorithm, we can add support for
    // more below ensure we read them in preference order from most secure to
    // least
    if (integrity->algorithm != HashAlgorithm::kNone) {
      ValidateIntegrityOrDie(base::as_byte_span(header), *integrity,
                             "<header>");
    } else {
      LOG(FATAL) << "No eligible hash for validatable asar archive: "
                 << RelativePath().value();
    }

    header_validated_ = true;
  }
#endif

  std::optional<base::Value> value =
      base::JSONReader::Read(header, base::JSON_PARSE_CHROMIUM_EXTENSIONS);
  if (!value || !value->is_dict()) {
    LOG(ERROR) << "Failed to parse header";
    return false;
  }

  header_size_ = 8 + size;
  header_ = std::move(*value).TakeDict();
  return true;
}

#if !BUILDFLAG(IS_MAC) && !BUILDFLAG(IS_WIN)
std::optional<IntegrityPayload> Archive::HeaderIntegrity() const {
  return std::nullopt;
}

std::optional<base::FilePath> Archive::RelativePath() const {
  return std::nullopt;
}
#endif

// Enough for every distinct path a large app probes during startup; past
// this the memo is simply started over rather than evicted entry by entry.
constexpr size_t kMaxNodeCacheEntries = 32 * 1024;

const base::DictValue* Archive::LookupNode(std::string_view path) const {
  DCHECK(header_);
  {
    base::AutoLock auto_lock(node_cache_lock_);
    auto it = node_cache_.find(path);
    if (it != node_cache_.end())
      return it->second;
  }
  const base::DictValue* node = GetNodeFromPath(path, *header_);
  base::AutoLock auto_lock(node_cache_lock_);
  if (node_cache_.size() >= kMaxNodeCacheEntries)
    node_cache_.clear();
  node_cache_.emplace(std::string(path), node);
  return node;
}

bool Archive::GetFileInfo(const base::FilePath& path, FileInfo* info) const {
  return GetFileInfo(path.AsUTF8Unsafe(), info, 0);
}

bool Archive::GetFileInfo(std::string_view path, FileInfo* info) const {
  return GetFileInfo(path, info, 0);
}

bool Archive::GetFileInfo(std::string_view path,
                          FileInfo* info,
                          int depth) const {
  if (!header_)
    return false;

  const base::DictValue* node = LookupNode(path);
  if (!node)
    return false;

  const std::string* link = node->FindString("link");
  if (link) {
    if (depth >= kMaxLinkDepth)
      return false;
    return GetFileInfo(*link, info, depth + 1);
  }

  return FillFileInfoWithNode(info, header_size_, file_size_, header_validated_,
                              node);
}

bool Archive::Stat(std::string_view path, Stats* stats) const {
  if (!header_)
    return false;

  const base::DictValue* node = LookupNode(path);
  if (!node)
    return false;

  if (node->Find("link")) {
    stats->type = FileType::kLink;
    return true;
  }

  if (node->Find("files")) {
    stats->type = FileType::kDirectory;
    return true;
  }

  return FillFileInfoWithNode(stats, header_size_, file_size_,
                              header_validated_, node);
}

bool Archive::Readdir(std::string_view path,
                      std::vector<std::string>* names,
                      std::vector<FileType>* types) const {
  if (!header_)
    return false;

  const base::DictValue* node = LookupNode(path);
  if (!node)
    return false;

  const base::DictValue* files_node = GetFilesNode(*header_, *node, 0);
  if (!files_node)
    return false;

  names->reserve(files_node->size());
  if (types)
    types->reserve(files_node->size());
  for (const auto iter : *files_node) {
    names->push_back(iter.first);
    if (types) {
      const base::DictValue* child = iter.second.GetIfDict();
      if (child && child->Find("link"))
        types->push_back(FileType::kLink);
      else if (child && child->Find("files"))
        types->push_back(FileType::kDirectory);
      else
        types->push_back(FileType::kFile);
    }
  }
  return true;
}

bool Archive::Realpath(std::string_view path, std::string* realpath) const {
  if (!header_)
    return false;

  const base::DictValue* node = LookupNode(path);
  if (!node)
    return false;

  const std::string* link = node->FindString("link");
  if (link) {
    *realpath = *link;
    return true;
  }

  realpath->assign(path);
  return true;
}

bool Archive::ResolvePath(const base::FilePath& path,
                          base::FilePath* resolved) const {
  if (!header_)
    return false;

  // Components still to walk, last one first. A link restarts the walk at the
  // archive root with its target's components ahead of the ones left over.
  std::vector<std::string> pending;
  const auto push_components = [&pending](std::string_view value) {
    std::vector<std::string> components;
    while (!value.empty()) {
      const size_t delimiter_position = value.find_first_of(kSeparators);
      const std::string_view component = value.substr(0, delimiter_position);
      if (!component.empty())
        components.emplace_back(component);
      if (delimiter_position == std::string_view::npos)
        break;
      value.remove_prefix(delimiter_position + 1);
    }
    pending.insert(pending.end(), components.rbegin(), components.rend());
  };
  push_components(path.AsUTF8Unsafe());

  const base::DictValue* node = &*header_;
  std::vector<std::string> walked;
  int hops = 0;
  while (!pending.empty()) {
    const std::string name = std::move(pending.back());
    pending.pop_back();
    const base::DictValue* files = node->FindDict("files");
    const base::DictValue* child = files ? files->FindDict(name) : nullptr;
    // A NUL would cut the name short once it is a base::FilePath.
    if (!child || name.find('\0') != std::string::npos)
      return false;
    if (const std::string* link = child->FindString("link")) {
      if (++hops > kMaxLinkDepth)
        return false;
      push_components(*link);
      node = &*header_;
      walked.clear();
      continue;
    }
    node = child;
    walked.push_back(name);
  }

  *resolved = base::FilePath::FromUTF8Unsafe(
      base::JoinString(walked, std::string_view(kSeparators, 1)));
  return true;
}

bool Archive::CopyFileOut(const base::FilePath& path, base::FilePath* out) {
  if (!header_)
    return false;

  base::AutoLock auto_lock(external_files_lock_);

  auto it = external_files_.find(path.value());
  if (it != external_files_.end()) {
    *out = it->second->path();
    return true;
  }

  FileInfo info;
  if (!GetFileInfo(path, &info))
    return false;

  if (info.unpacked) {
    *out = path_.AddExtension(FILE_PATH_LITERAL("unpacked")).Append(path);
    return true;
  }

  auto temp_file = std::make_unique<ScopedTemporaryFile>();
  base::FilePath::StringType ext = path.Extension();
  if (!temp_file->InitFromFile(&file_, ext, info.offset, info.size,
                               info.integrity))
    return false;

#if BUILDFLAG(IS_POSIX)
  {
    // The temporary file is a cached, integrity-validated copy that may be
    // handed out again for the lifetime of this process, so make it read-only
    // to keep it from being modified out from under later consumers.
    electron::ScopedAllowBlockingForElectron allow_blocking;
    base::SetPosixFilePermissions(temp_file->path(),
                                  info.executable ? 0555 : 0444);
  }
#endif

  *out = temp_file->path();
  external_files_[path.value()] = std::move(temp_file);
  return true;
}

bool Archive::ReadFileAt(uint64_t offset, base::span<uint8_t> buf) {
  if (!file_.IsValid())
    return false;

  // Concurrent reads of |file_| are safe as long as every reader passes an
  // explicit offset (POSIX uses pread(); on Windows the offset is passed via
  // OVERLAPPED, though the shared file position still advances). All in-tree
  // readers of this handle - here, ScopedTemporaryFile::InitFromFile(), and
  // the fs wrapper reading GetUnsafeFD() - do so; the only current-position
  // reads happen in Init(), before the archive is shared.
  electron::ScopedAllowBlockingForElectron allow_blocking;
  return file_.ReadAndCheck(offset, buf);
}

base::File Archive::DuplicateFile() {
  // Duplicate() on an invalid file returns an invalid file.
  electron::ScopedAllowBlockingForElectron allow_blocking;
  return file_.Duplicate();
}

int Archive::GetUnsafeFD() const {
  return fd_;
}

}  // namespace asar
