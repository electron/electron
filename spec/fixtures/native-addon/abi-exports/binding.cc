#include <cppgc/platform.h>
#if !defined(_WIN32)
#include <cppgc/process-heap-statistics.h>
#endif
#include <node.h>
#include <uv.h>
#include <v8.h>

#include <cstdint>
#include <utility>

namespace {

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

// Exercises node:: subclassing with an out-of-line constructor and virtual
// destructor.
class TestAsyncResource final : public node::AsyncResource {
 public:
  TestAsyncResource(v8::Isolate* isolate, v8::Local<v8::Object> resource)
      : node::AsyncResource(isolate, resource, "TestAsyncResource") {}
};

// Exercises cppgc:: virtual class exports (GetTracingController()).
class TestCppgcPlatform final : public cppgc::Platform {
 public:
  cppgc::PageAllocator* GetPageAllocator() override { return nullptr; }
  double MonotonicallyIncreasingTime() override { return 0.0; }
};

void CheckExports(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> context = isolate->GetCurrentContext();

  // Round-trip a value through a ValueSerializer::Delegate subclass. On
  // non-Windows platforms, also instantiate a concrete
  // ValueDeserializer::Delegate (whose inline constructor directly references
  // _ZTVN2v817ValueDeserializer8DelegateE on Itanium ABI targets); Windows
  // links addons with /DELAYLOAD:node.exe, which rejects data-symbol imports
  // such as dllimport vftables and static data members (LNK1194).
  TestSerializerDelegate ser_delegate(isolate);
  v8::ValueSerializer serializer(isolate, &ser_delegate);
  serializer.WriteHeader();
  bool wrote = serializer.WriteValue(context, v8::Integer::New(isolate, 42))
                   .FromMaybe(false);
  std::pair<uint8_t*, size_t> data = serializer.Release();

#if !defined(_WIN32)
  v8::ValueDeserializer::Delegate deser_delegate;
  v8::ValueDeserializer deserializer(isolate, data.first, data.second,
                                     &deser_delegate);
#else
  v8::ValueDeserializer deserializer(isolate, data.first, data.second);
#endif
  bool read_hdr = deserializer.ReadHeader(context).FromMaybe(false);
  v8::Local<v8::Value> roundtrip;
  bool read_val =
      read_hdr && deserializer.ReadValue(context).ToLocal(&roundtrip);
  ser_delegate.FreeBufferMemory(data.first);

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

  TestCppgcPlatform cppgc_platform;
  cppgc::TracingController* tracing = cppgc_platform.GetTracingController();
#if !defined(_WIN32)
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
  out->Set(context, v8::String::NewFromUtf8Literal(isolate, "cppgcTracing"),
           v8::Boolean::New(isolate, tracing != nullptr))
      .Check();
#if !defined(_WIN32)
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
