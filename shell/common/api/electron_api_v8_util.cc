// Copyright (c) 2013 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include <iterator>
#include <string>
#include <utility>

#include "base/dcheck_is_on.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/process/process.h"
#include "base/run_loop.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "gin/arguments.h"
#include "shell/common/gin_helper/dictionary.h"
#include "shell/common/gin_helper/promise.h"
#include "shell/common/node_includes.h"
#include "shell/common/v8_util.h"
#include "url/origin.h"
#include "v8/include/v8-profiler.h"

namespace gin {

template <typename Type1, typename Type2>
struct Converter<std::pair<Type1, Type2>> {
  static bool FromV8(v8::Isolate* isolate,
                     v8::Local<v8::Value> val,
                     std::pair<Type1, Type2>* out) {
    if (!val->IsArray())
      return false;

    v8::Local<v8::Array> array = val.As<v8::Array>();
    if (array->Length() != 2)
      return false;

    auto context = isolate->GetCurrentContext();
    return Converter<Type1>::FromV8(
               isolate, array->Get(context, 0).ToLocalChecked(), &out->first) &&
           Converter<Type2>::FromV8(
               isolate, array->Get(context, 1).ToLocalChecked(), &out->second);
  }
};

}  // namespace gin

namespace {

v8::Local<v8::Value> GetHiddenValue(v8::Isolate* isolate,
                                    v8::Local<v8::Object> object,
                                    v8::Local<v8::String> key) {
  v8::Local<v8::Context> context = isolate->GetCurrentContext();
  v8::Local<v8::Private> privateKey = v8::Private::ForApi(isolate, key);
  v8::Local<v8::Value> value;
  v8::Maybe<bool> result = object->HasPrivate(context, privateKey);
  if (!(result.IsJust() && result.FromJust()))
    return {};
  if (object->GetPrivate(context, privateKey).ToLocal(&value))
    return value;
  return {};
}

void SetHiddenValue(v8::Isolate* isolate,
                    v8::Local<v8::Object> object,
                    v8::Local<v8::String> key,
                    v8::Local<v8::Value> value) {
  if (value.IsEmpty())
    return;
  v8::Local<v8::Context> context = isolate->GetCurrentContext();
  v8::Local<v8::Private> privateKey = v8::Private::ForApi(isolate, key);
  object->SetPrivate(context, privateKey, value);
}

void TakeHeapSnapshot(v8::Isolate* isolate) {
  isolate->GetHeapProfiler()->TakeHeapSnapshot();
}

// requestGarbageCollectionForTesting([{ execution: 'sync' | 'async' }])
//
// Forces a full garbage collection. The default ('sync') collects immediately,
// which means the native stack is scanned conservatively: any word on it that
// looks like a pointer into the C++ (cppgc) heap keeps that object alive, and a
// stale pointer left behind by an earlier native frame is enough. That makes a
// synchronous request unsuitable for asserting that an unreferenced C++ object
// is reclaimed. With { execution: 'async' } the collection instead runs from a
// fresh non-nestable task, where the stack holds no heap pointers and is not
// scanned. This mirrors `gc({ type: 'major', execution: 'async' })` from
// --expose-gc.
v8::Local<v8::Value> RequestGarbageCollectionForTesting(gin::Arguments* args) {
  v8::Isolate* isolate = args->isolate();
  std::string execution;
  gin_helper::Dictionary options;
  if (args->GetNext(&options))
    options.Get("execution", &execution);
  if (execution != "async") {
    isolate->RequestGarbageCollectionForTesting(
        v8::Isolate::GarbageCollectionType::kFullGarbageCollection);
    return v8::Undefined(isolate);
  }

  gin_helper::Promise<void> promise(isolate);
  v8::Local<v8::Promise> handle = promise.GetHandle();
  // Wrapper destructors queue their NativePeer during cppgc sweeping via
  // PostNonNestableTask(ReleaseAndDeleteQueuedPeers). Bind the reply to the
  // current sequence so promise.Resolve() is posted after the GC task (and any
  // peer teardown tasks it queued) rather than running before them.
  base::SequencedTaskRunner::GetCurrentDefault()->PostNonNestableTask(
      FROM_HERE,
      base::BindOnce(
          [](v8::Isolate* isolate) {
            isolate->RequestGarbageCollectionForTesting(
                v8::Isolate::GarbageCollectionType::kFullGarbageCollection,
                v8::StackState::kNoHeapPointers);
          },
          base::Unretained(isolate))
          .Then(base::BindPostTaskToCurrentDefault(
              base::BindOnce(&gin_helper::Promise<void>::ResolvePromise,
                             std::move(promise)))));
  return handle;
}

// This causes a fatal error by creating a circular extension dependency.
void TriggerFatalErrorForTesting(v8::Isolate* isolate) {
  static const char* aDeps[] = {"B"};
  v8::RegisterExtension(
      std::make_unique<v8::Extension>("A", "", std::size(aDeps), aDeps));
  static const char* bDeps[] = {"A"};
  v8::RegisterExtension(
      std::make_unique<v8::Extension>("B", "", std::size(aDeps), bDeps));
  v8::ExtensionConfiguration config(1, bDeps);
  v8::Context::New(isolate, &config);
}

void RunUntilIdle() {
  base::RunLoop().RunUntilIdle();
}

// Ends the process now with the given exit code, running no atexit handlers
// or static destructors. The asar fs wrapper calls this on an integrity
// violation: libc exit() would tear down statics while Chromium's threads are
// still live, which intermittently faults (0xC0000005 on Windows).
void ExitImmediately(gin::Arguments* args) {
  int code = 1;
  args->GetNext(&code);
  base::Process::TerminateCurrentProcessImmediately(code);
}

#if DCHECK_IS_ON()
// Test-only (DCHECK builds): per-process map of builtin id
// (internal/electron/js2c/* bundles and Node's own lib/ builtins compiled so
// far in this process) -> whether its build-time/snapshot code cache was
// consumed. Backs the code-cache spec.
v8::Local<v8::Value> GetJs2cCodeCacheStatus(v8::Isolate* isolate) {
  gin_helper::Dictionary dict = gin_helper::Dictionary::CreateEmpty(isolate);
  for (const auto& [id, accepted] : node::builtins::ElectronJs2cCacheStatus())
    dict.Set(id, accepted);
  return dict.GetHandle();
}
#endif

void Initialize(v8::Local<v8::Object> exports,
                v8::Local<v8::Value> unused,
                v8::Local<v8::Context> context,
                void* priv) {
  v8::Isolate* const isolate = v8::Isolate::GetCurrent();
  gin_helper::Dictionary dict{isolate, exports};
  dict.SetMethod<&GetHiddenValue>("getHiddenValue");
  dict.SetMethod<&SetHiddenValue>("setHiddenValue");
  dict.SetMethod<&TakeHeapSnapshot>("takeHeapSnapshot");
  dict.SetMethod<&RequestGarbageCollectionForTesting>(
      "requestGarbageCollectionForTesting");
  dict.SetMethod<&TriggerFatalErrorForTesting>("triggerFatalErrorForTesting");
  dict.SetMethod<&RunUntilIdle>("runUntilIdle");
  dict.SetMethod<&ExitImmediately>("exitImmediately");
#if DCHECK_IS_ON()
  dict.SetMethod<&GetJs2cCodeCacheStatus>("getJs2cCodeCacheStatus");
  dict.SetMethod<&electron::SetIpcSerializationBufferLimitForTesting>(
      "setIpcSerializationBufferLimitForTesting");
#endif
}

}  // namespace

NODE_LINKED_BINDING_CONTEXT_AWARE(electron_common_v8_util, Initialize)
