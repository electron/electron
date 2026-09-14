// Copyright (c) 2020 Slack Technologies, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/common/v8_util.h"

#include <algorithm>
#include <cstdint>
#include <limits>
#include <utility>
#include <vector>

#include "base/base_switches.h"
#include "base/containers/heap_array.h"
#include "base/dcheck_is_on.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/stack_allocated.h"
#include "base/numerics/clamped_math.h"
#include "gin/converter.h"
#include "gin/public/wrapper_info.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "shell/common/api/electron_api_native_image.h"
#include "shell/common/gin_helper/wrappable_pointer_tags.h"
#include "shell/common/process_util.h"
#include "shell/common/serialized_value.h"
#include "skia/public/mojom/bitmap.mojom.h"
#include "third_party/blink/public/common/messaging/cloneable_message.h"
#include "third_party/blink/public/common/messaging/web_message_port.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/image/image_skia_rep.h"
#include "v8/include/v8.h"

#if BUILDFLAG(IS_LINUX) && (defined(ARCH_CPU_X86_64) || defined(ARCH_CPU_ARM64))
#define ENABLE_WEB_ASSEMBLY_TRAP_HANDLER_LINUX
#include <signal.h>

#include "base/command_line.h"
#include "base/debug/stack_trace.h"
#include "components/crash/core/app/crashpad.h"  // nogncheck
#include "content/public/common/content_switches.h"
#include "v8/include/v8-wasm-trap-handler-posix.h"
#endif

namespace electron {

namespace {

constexpr uint8_t kNativeImageTag = 'i';
constexpr uint8_t kTrailerOffsetTag = 0xFE;
constexpr uint8_t kVersionTag = 0xFF;

bool IsElectronApiWrapper(v8::Isolate* isolate, v8::Local<v8::Object> object) {
  if (!object->IsApiWrapper())
    return false;
  // The serializer sees Blink, Node and gin wrappers too, so unwrap with the
  // generic range and check the type info rather than probing with our tags.
  auto* wrappable = v8::Object::Unwrap<v8::Object::Wrappable>(
      isolate, object, v8::kObjectWrappableTagRange);
  if (!wrappable)
    return false;
  const v8::Object::WrapperTypeInfo* info = wrappable->GetWrapperTypeInfo();
  if (!info || info->type_id != gin::kEmbedderNativeGin)
    return false;
  return kElectronWrappableTagRange.Contains(static_cast<v8::CppHeapPointerTag>(
      static_cast<const gin::WrapperInfo*>(info)->pointer_tag));
}

// Chromium rejects shared memory above INT_MAX on Apple, while Windows rounds
// up to 64 KiB before applying the same limit. Round down to the largest size
// both accept:
// https://chromium.googlesource.com/chromium/src/+/7fa60cb68134571585fc14168d4d76888c7724de/base/memory/platform_shared_memory_region_apple.cc#136
// https://chromium.googlesource.com/chromium/src/+/7fa60cb68134571585fc14168d4d76888c7724de/base/memory/platform_shared_memory_region_win.cc#291
constexpr size_t kMaxIpcSerializationBufferSize =
    (std::numeric_limits<int>::max() / (64 * 1024)) * (64 * 1024);

#if DCHECK_IS_ON()
thread_local size_t g_ipc_serialization_buffer_limit =
    kMaxIpcSerializationBufferSize;
#endif

size_t GetIpcSerializationBufferLimit() {
#if DCHECK_IS_ON()
  return g_ipc_serialization_buffer_limit;
#else
  return kMaxIpcSerializationBufferSize;
#endif
}

}  // namespace

class V8Serializer : public v8::ValueSerializer::Delegate {
  STACK_ALLOCATED();

 public:
  explicit V8Serializer(v8::Isolate* isolate)
      : isolate_(isolate), serializer_(isolate, this) {}
  ~V8Serializer() override = default;

  bool Serialize(v8::Local<v8::Value> value, blink::CloneableMessage* out) {
    size_t length;
    if (!Write(value, &length))
      return false;
    heap_.resize(length);
    out->owned_encoded_message = std::move(heap_);
    out->encoded_message = out->owned_encoded_message;
    out->sender_agent_cluster_id =
        blink::WebMessagePort::GetEmbedderAgentClusterID();
    return true;
  }

  // Large values continue in the shared memory region they will be sent in.
  // Only such a region may travel larger than the payload (its spare bytes are
  // kernel-zeroed or this value's own); heap-backed results are trimmed.
  bool Serialize(v8::Local<v8::Value> value, SerializedValue* out) {
    use_transport_buffer_ = true;
    size_t length;
    if (!Write(value, &length))
      return false;
    if (transport_.size() == 0 ||
        length <= mojo_base::BigBuffer::kMaxInlineBytes) {
      base::span<const uint8_t> written =
          transport_.size() ? base::span(transport_) : base::span(heap_);
      mojo_base::BigBuffer exact(written.first(length));
      transport_ = std::move(exact);
    }
    *out = SerializedValue(std::move(transport_), length);
    return true;
  }

  // v8::ValueSerializer::Delegate
  void* ReallocateBufferMemory(void* old_buffer,
                               size_t size,
                               size_t* actual_size) override {
    base::span<const uint8_t> written =
        transport_.size() ? base::span(transport_) : base::span(heap_);
    // V8 asks for max(required, 2 * capacity) + 64, so a request beyond plain
    // doubling tells how many bytes the value needs now; move to shared memory
    // once that exceeds an inline message, and grow regions 4x after that.
    const size_t needed = size > 2 * capacity_ + 64 ? size - 64 : capacity_ + 1;
    if (use_transport_buffer_ &&
        needed > mojo_base::BigBuffer::kMaxInlineBytes) {
      const size_t buffer_limit = GetIpcSerializationBufferLimit();
      if (size > buffer_limit) {
        // V8 treats a null return as allocation failure and will throw an error.
        // https://v8.github.io/api/head/classv8_1_1ValueSerializer_1_1Delegate.html#a084ffe43274c09c462e8e6316744eea6 
        return nullptr;
      }
      const size_t grown_capacity = std::min(
          buffer_limit, base::ClampMul(capacity_, size_t{4}).RawValue());
      mojo_base::BigBuffer bigger(std::max(size, grown_capacity));
      // Only kernel-zeroed shared memory is adopted; if the region could not
      // be created BigBuffer falls back to uninitialized heap, so stay on ours.
      if (bigger.storage_type() ==
          mojo_base::BigBuffer::StorageType::kSharedMemory) {
        base::span(bigger).first(capacity_).copy_from(written.first(capacity_));
        transport_ = std::move(bigger);
        heap_ = {};
        capacity_ = transport_.size();
        *actual_size = capacity_;
        return transport_.data();
      }
    }
    if (transport_.size() != 0) {
      base::span<const uint8_t> kept = written.first(capacity_);
      std::vector<uint8_t> heap(kept.begin(), kept.end());
      transport_ = {};
      heap_ = std::move(heap);
    }
    heap_.resize(size);
    capacity_ = heap_.size();
    *actual_size = capacity_;
    return heap_.data();
  }

  void FreeBufferMemory(void* buffer) override {
    heap_ = {};
    transport_ = {};
    capacity_ = 0;
  }

  bool HasCustomHostObject(v8::Isolate* isolate) override { return true; }

  v8::Maybe<bool> IsHostObject(v8::Isolate* isolate,
                               v8::Local<v8::Object> object) override {
    if (IsElectronApiWrapper(isolate, object))
      return v8::Just(true);
    return v8::ValueSerializer::Delegate::IsHostObject(isolate, object);
  }

  v8::Maybe<bool> WriteHostObject(v8::Isolate* isolate,
                                  v8::Local<v8::Object> object) override {
    api::NativeImage* native_image;
    if (gin::ConvertFromV8(isolate, object, &native_image)) {
      // Serialize the NativeImage
      WriteTag(kNativeImageTag);
      gfx::ImageSkia image = native_image->image().AsImageSkia();
      std::vector<gfx::ImageSkiaRep> image_reps = image.image_reps();
      serializer_.WriteUint32(image_reps.size());
      for (const auto& rep : image_reps) {
        serializer_.WriteDouble(rep.scale());
        const SkBitmap& bitmap = rep.GetBitmap();
        std::vector<uint8_t> bytes =
            skia::mojom::InlineBitmap::Serialize(&bitmap);
        serializer_.WriteUint32(bytes.size());
        serializer_.WriteRawBytes(bytes.data(), bytes.size());
      }
      return v8::Just(true);
    } else {
      return v8::ValueSerializer::Delegate::WriteHostObject(isolate, object);
    }
  }

  void ThrowDataCloneError(v8::Local<v8::String> message) override {
    ThrowExceptionIfNone(v8::Exception::Error(message));
  }

 private:
  void ThrowExceptionIfNone(v8::Local<v8::Value> exception) {
    if (!isolate_->HasPendingException())
      isolate_->ThrowException(exception);
  }

  bool Write(v8::Local<v8::Value> value, size_t* length) {
    v8::MicrotasksScope microtasks_scope(
        isolate_->GetCurrentContext(),
        v8::MicrotasksScope::kDoNotRunMicrotasks);
    WriteBlinkEnvelope(19);

    serializer_.WriteHeader();
    bool wrote_value;
    if (!serializer_.WriteValue(isolate_->GetCurrentContext(), value)
             .To(&wrote_value)) {
      ThrowExceptionIfNone(v8::Exception::Error(
          gin::StringToV8(isolate_, "An object could not be cloned.")));
      return false;
    }
    DCHECK(wrote_value);

    const auto [data_bytes, data_len] = serializer_.Release();
    DCHECK_EQ(data_bytes, transport_.size() ? transport_.data() : heap_.data());
    DCHECK_LE(data_len, capacity_);
    *length = data_len;
    return true;
  }

  void WriteTag(const uint8_t tag) { serializer_.WriteRawBytes(&tag, 1U); }

  void WriteBlinkEnvelope(uint32_t blink_version) {
    // Write a dummy blink version envelope for compatibility with
    // blink::V8ScriptValueSerializer
    WriteTag(kVersionTag);
    serializer_.WriteUint32(blink_version);
  }

  v8::Isolate* isolate_;
  std::vector<uint8_t> heap_;
  mojo_base::BigBuffer transport_;
  size_t capacity_ = 0;
  bool use_transport_buffer_ = false;
  v8::ValueSerializer serializer_;
};

#if DCHECK_IS_ON()
void SetIpcSerializationBufferLimitForTesting(size_t limit) {
  DCHECK(limit == 0 || limit > mojo_base::BigBuffer::kMaxInlineBytes);
  g_ipc_serialization_buffer_limit =
      limit == 0 ? kMaxIpcSerializationBufferSize : limit;
}
#endif

class V8Deserializer : public v8::ValueDeserializer::Delegate {
  STACK_ALLOCATED();

 public:
  V8Deserializer(v8::Isolate* isolate, base::span<const uint8_t> data)
      : isolate_(isolate),
        deserializer_(isolate, data.data(), data.size(), this) {}
  V8Deserializer(v8::Isolate* isolate, const blink::CloneableMessage& message)
      : V8Deserializer(isolate, message.encoded_message) {}

  v8::Local<v8::Value> Deserialize() {
    v8::EscapableHandleScope scope(isolate_);
    auto context = isolate_->GetCurrentContext();

    uint32_t blink_version;
    if (!ReadBlinkEnvelope(&blink_version))
      return v8::Null(isolate_);

    bool read_header;
    if (!deserializer_.ReadHeader(context).To(&read_header))
      return v8::Null(isolate_);
    DCHECK(read_header);
    v8::Local<v8::Value> value;
    if (!deserializer_.ReadValue(context).ToLocal(&value))
      return v8::Null(isolate_);
    return scope.Escape(value);
  }

  v8::MaybeLocal<v8::Object> ReadHostObject(v8::Isolate* isolate) override {
    uint8_t tag = 0;
    if (!ReadTag(&tag))
      return v8::ValueDeserializer::Delegate::ReadHostObject(isolate);
    switch (tag) {
      case kNativeImageTag:
        if (api::NativeImage* native_image = ReadNativeImage(isolate))
          return native_image->GetWrapper(isolate);
        break;
    }
    // Throws an exception.
    return v8::ValueDeserializer::Delegate::ReadHostObject(isolate);
  }

 private:
  bool ReadTag(uint8_t* tag) {
    const void* tag_bytes = nullptr;
    if (!deserializer_.ReadRawBytes(1, &tag_bytes))
      return false;
    *tag = *reinterpret_cast<const uint8_t*>(tag_bytes);
    return true;
  }

  bool ReadBlinkEnvelope(uint32_t* blink_version) {
    // Read a dummy blink version envelope for compatibility with
    // blink::V8ScriptValueDeserializer
    uint8_t tag = 0;
    if (!ReadTag(&tag) || tag != kVersionTag)
      return false;
    if (!deserializer_.ReadUint32(blink_version))
      return false;
    static constexpr uint32_t kMinWireFormatVersionWithTrailer = 21;
    if (*blink_version >= kMinWireFormatVersionWithTrailer) {
      // In these versions, we expect kTrailerOffsetTag (0xFE) followed by an
      // offset and size. See details in
      // third_party/blink/renderer/core/v8/serialization/serialization_tag.h.
      uint8_t trailer_offset_tag = 0;
      if (!ReadTag(&trailer_offset_tag) ||
          trailer_offset_tag != kTrailerOffsetTag)
        return false;
      const void* trailer_offset_and_size_bytes = nullptr;
      static constexpr size_t kTrailerOffsetDataSize =
          sizeof(uint64_t) + sizeof(uint32_t);
      if (!deserializer_.ReadRawBytes(kTrailerOffsetDataSize,
                                      &trailer_offset_and_size_bytes))
        return false;
    }

    return true;
  }

  api::NativeImage* ReadNativeImage(v8::Isolate* isolate) {
    gfx::ImageSkia image_skia;
    uint32_t num_reps = 0;
    if (!deserializer_.ReadUint32(&num_reps))
      return nullptr;
    for (uint32_t i = 0; i < num_reps; i++) {
      double scale = 0.0;
      if (!deserializer_.ReadDouble(&scale))
        return nullptr;
      uint32_t bitmap_size_bytes = 0;
      if (!deserializer_.ReadUint32(&bitmap_size_bytes))
        return nullptr;
      const void* bitmap_data = nullptr;
      if (!deserializer_.ReadRawBytes(bitmap_size_bytes, &bitmap_data))
        return nullptr;
      SkBitmap bitmap;
      if (!skia::mojom::InlineBitmap::Deserialize(bitmap_data,
                                                  bitmap_size_bytes, &bitmap))
        return nullptr;
      image_skia.AddRepresentation(gfx::ImageSkiaRep(bitmap, scale));
    }
    gfx::Image image(image_skia);
    return api::NativeImage::Create(isolate, image);
  }

  v8::Isolate* isolate_;
  v8::ValueDeserializer deserializer_;
};

bool SerializeV8Value(v8::Isolate* isolate,
                      v8::Local<v8::Value> value,
                      blink::CloneableMessage* out) {
  return V8Serializer(isolate).Serialize(value, out);
}

bool SerializeV8Value(v8::Isolate* isolate,
                      v8::Local<v8::Value> value,
                      SerializedValue* out) {
  return V8Serializer(isolate).Serialize(value, out);
}

v8::Local<v8::Value> DeserializeV8Value(v8::Isolate* isolate,
                                        const blink::CloneableMessage& in) {
  return V8Deserializer(isolate, in).Deserialize();
}

v8::Local<v8::Value> DeserializeV8Value(v8::Isolate* isolate,
                                        const SerializedValue& in) {
  // The process that sent a shared-memory payload can still write to it while
  // it is parsed here; only renderers parse in place, everyone else a copy.
  if (in.is_shared_memory() && !IsRendererProcess()) {
    auto copy = base::HeapArray<uint8_t>::CopiedFrom(in.bytes());
    return V8Deserializer(isolate, copy.as_span()).Deserialize();
  }
  return V8Deserializer(isolate, in.bytes()).Deserialize();
}

v8::Local<v8::Value> DeserializeV8Value(v8::Isolate* isolate,
                                        base::span<const uint8_t> data) {
  return V8Deserializer(isolate, data).Deserialize();
}

void SetUpWebAssemblyTrapHandler() {
#if BUILDFLAG(IS_WIN)
  // On Windows we use the default trap handler provided by V8.
  v8::V8::EnableWebAssemblyTrapHandler(true);
#elif BUILDFLAG(IS_MAC)
  // On macOS, Crashpad uses exception ports to handle signals in a
  // different process. As we cannot just pass a callback to this other
  // process, we ask V8 to install its own signal handler to deal with
  // WebAssembly traps.
  v8::V8::EnableWebAssemblyTrapHandler(true);
#elif defined(ENABLE_WEB_ASSEMBLY_TRAP_HANDLER_LINUX)
  const bool crash_reporter_enabled =
      crash_reporter::GetHandlerSocket(nullptr, nullptr);

  if (crash_reporter_enabled) {
    // If either --enable-crash-reporter or --enable-crash-reporter-for-testing
    // is enabled it should take care of signal handling for us, use the default
    // implementation which doesn't register an additional handler.
    v8::V8::EnableWebAssemblyTrapHandler(false);
    return;
  }

  // The stack dump callback below only runs if base's in-process stack dump
  // handlers are installed, which official builds skip unless
  // ELECTRON_ENABLE_STACK_DUMPING is set. When nothing handles SIGSEGV yet,
  // let V8 install its own handler instead.
  struct sigaction current_action = {};
  const bool no_sigsegv_handler =
      sigaction(SIGSEGV, nullptr, &current_action) == 0 &&
      !(current_action.sa_flags & SA_SIGINFO) &&
      current_action.sa_handler == SIG_DFL;

  const bool use_v8_default_handler =
      no_sigsegv_handler || base::CommandLine::ForCurrentProcess()->HasSwitch(
                                ::switches::kDisableInProcessStackTraces);

  if (use_v8_default_handler) {
    // There is no signal handler yet, but it's okay if v8 registers one.
    v8::V8::EnableWebAssemblyTrapHandler(/*use_v8_signal_handler=*/true);
    return;
  }

  if (base::debug::SetStackDumpFirstChanceCallback(
          v8::TryHandleWebAssemblyTrapPosix)) {
    // Crashpad and Breakpad are disabled, but the in-process stack dump
    // handlers are enabled, so set the callback on the stack dump handlers.
    v8::V8::EnableWebAssemblyTrapHandler(/*use_v8_signal_handler=*/false);
    return;
  }

  // As the registration of the callback failed, we don't enable trap
  // handlers.
#endif
}

namespace util {

/**
 * SAFETY: There is not yet any v8::ArrayBufferView API that passes the
 * UNSAFE_BUFFER_USAGE test, so let's isolate the unsafe API here.
 *
 * Where possible, Electron should use spans returned here instead of
 * |v8::ArrayBufferView::GetBuffer()->Data()|,
 * |v8::ArrayBufferView::ByteOffset()|,
 * |v8::ArrayBufferView::ByteLength()|.
 */
base::span<uint8_t> as_byte_span(v8::Local<v8::ArrayBufferView> val) {
  uint8_t* data = UNSAFE_BUFFERS(
      static_cast<uint8_t*>(val->GetBuffer()->Data()) + val->ByteOffset());
  const size_t size = val->ByteLength();
  return UNSAFE_BUFFERS(base::span{data, size});
}

}  // namespace util
}  // namespace electron
