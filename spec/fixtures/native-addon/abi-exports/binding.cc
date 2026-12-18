#include <cppgc/platform.h>
#if !defined(_WIN32)
#include <cppgc/process-heap-statistics.h>
#endif
#include <node.h>
#include <uv.h>
#include <v8.h>

#include <cstdint>
#include <utility>

// Installing the spec dependencies first builds this addon against Node.js's
// headers, whose V8 can predate cppgc::IsInitialized() (added in V8 13.6). It
// is rebuilt against Electron's headers before the spec runs.
#if V8_MAJOR_VERSION > 13 || (V8_MAJOR_VERSION == 13 && V8_MINOR_VERSION >= 6)
#define HAS_CPPGC_IS_INITIALIZED
#endif

namespace {

// Windows links addons with /DELAYLOAD:node.exe, which rejects data-symbol
// imports (LNK1194). Constructing or destroying a subclass of a dllimport
// polymorphic class (v8::ValueSerializer::Delegate, cppgc::Platform) makes
// MSVC inline the base constructor or destructor, which stores the base
// class's dllimport vftable, so the subclass coverage below is not built on
// Windows.
#if !defined(_WIN32)
// Exercises v8:: virtual inheritance and out-of-line Delegate methods.
class TestSerializerDelegate final : public v8::ValueSerializer::Delegate {
 public:
  explicit TestSerializerDelegate(v8::Isolate* isolate) : isolate_(isolate) {}

  void ThrowDataCloneError(v8::Local<v8::String> message) override {
    isolate_->ThrowException(v8::Exception::Error(message));
  }

 private:
  v8::Isolate* isolate_;
};

// Exercises cppgc:: virtual class exports (GetTracingController()).
class TestCppgcPlatform final : public cppgc::Platform {
 public:
  cppgc::PageAllocator* GetPageAllocator() override { return nullptr; }
  double MonotonicallyIncreasingTime() override { return 0.0; }
};
#endif

// Exercises node:: subclassing with an out-of-line constructor and virtual
// destructor.
class TestAsyncResource final : public node::AsyncResource {
 public:
  TestAsyncResource(v8::Isolate* isolate, v8::Local<v8::Object> resource)
      : node::AsyncResource(isolate, resource, "TestAsyncResource") {}
};

void CheckExports(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> context = isolate->GetCurrentContext();

#if !defined(_WIN32)
  // Round-trip a value through a ValueSerializer::Delegate subclass and a
  // concrete ValueDeserializer::Delegate (whose inline constructor directly
  // references _ZTVN2v817ValueDeserializer8DelegateE on Itanium ABI targets).
  TestSerializerDelegate ser_delegate(isolate);
  v8::ValueSerializer serializer(isolate, &ser_delegate);
  serializer.WriteHeader();
  bool wrote = serializer.WriteValue(context, v8::Integer::New(isolate, 42))
                   .FromMaybe(false);
  std::pair<uint8_t*, size_t> data = serializer.Release();

  v8::ValueDeserializer::Delegate deser_delegate;
  v8::ValueDeserializer deserializer(isolate, data.first, data.second,
                                     &deser_delegate);
  bool read_hdr = deserializer.ReadHeader(context).FromMaybe(false);
  v8::Local<v8::Value> roundtrip;
  bool read_val =
      read_hdr && deserializer.ReadValue(context).ToLocal(&roundtrip);
  ser_delegate.FreeBufferMemory(data.first);
#else
  // Without a Delegate, a ValueSerializer buffer can only be freed by V8's
  // allocator, and v8::JSON::Parse() takes a std::optional that an addon
  // built against another C++ standard library can't link to, so round-trip
  // the value through v8::JSON::Stringify() and Value::ToNumber() instead.
  v8::Local<v8::String> json;
  bool wrote = v8::JSON::Stringify(context, v8::Integer::New(isolate, 42))
                   .ToLocal(&json);
  v8::Local<v8::Value> roundtrip;
  bool read_val = wrote && json->ToNumber(context).ToLocal(&roundtrip);
#endif

  v8::Local<v8::Object> resource = v8::Object::New(isolate);
  TestAsyncResource async_res(isolate, resource);
  double async_id = async_res.get_async_id();
  v8::Local<v8::Value> callback_result = v8::Undefined(isolate);
  if (args.Length() >= 1 && args[0]->IsFunction()) {
    if (!async_res.MakeCallback(args[0].As<v8::Function>(), 0, nullptr)
             .ToLocal(&callback_result)) {
      return;
    }
  }

#if defined(HAS_CPPGC_IS_INITIALIZED)
  bool cppgc_initialized = cppgc::IsInitialized();
#endif
#if !defined(_WIN32)
  TestCppgcPlatform cppgc_platform;
  cppgc::TracingController* tracing = cppgc_platform.GetTracingController();
  size_t cppgc_bytes = cppgc::ProcessHeapStatistics::TotalAllocatedObjectSize();
#endif

  unsigned int uv_ver = uv_version();
  const char* uv_ver_str = uv_version_string();

  v8::Local<v8::Object> out = v8::Object::New(isolate);
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "roundtrip"),
           (wrote && read_val) ? roundtrip
                               : v8::Undefined(isolate).As<v8::Value>())
      .Check();
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "asyncId"),
           v8::Number::New(isolate, async_id))
      .Check();
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "callbackResult"),
           callback_result)
      .Check();
#if defined(HAS_CPPGC_IS_INITIALIZED)
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "cppgcInitialized"),
           v8::Boolean::New(isolate, cppgc_initialized))
      .Check();
#endif
#if !defined(_WIN32)
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "cppgcTracing"),
           v8::Boolean::New(isolate, tracing != nullptr))
      .Check();
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "cppgcBytes"),
           v8::Number::New(isolate, static_cast<double>(cppgc_bytes)))
      .Check();
#endif
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "uvVersion"),
           v8::Integer::NewFromUnsigned(isolate, uv_ver))
      .Check();
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "uvVersionString"),
           v8::String::NewFromUtf8(isolate, uv_ver_str).ToLocalChecked())
      .Check();
  args.GetReturnValue().Set(out);
}

}  // namespace

NODE_MODULE_INIT(/* exports, module, context */) {
  v8::Isolate* isolate = v8::Isolate::GetCurrent();
  exports
      ->Set(context, v8::String::NewFromUtf8Literal(isolate, "checkExports"),
            v8::Function::New(context, CheckExports).ToLocalChecked())
      .Check();
}
