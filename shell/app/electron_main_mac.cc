// Copyright (c) 2022 Slack Technologies, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include <sysexits.h>

#include <cstdlib>
#include <iostream>
#include <memory>
#include <string>
#include <string_view>

#include "base/compiler_specific.h"
#include "base/strings/cstring_view.h"
#include "electron/fuses.h"
#include "electron/mas.h"
#include "shell/app/electron_library_main.h"
#include "shell/app/uv_stdio_fix.h"
#include "shell/common/electron_constants.h"

#if !defined(HELPER_EXECUTABLE) && !IS_MAS_BUILD()
#include <mach/mach.h>
#include <servers/bootstrap.h>
#endif

#if defined(HELPER_EXECUTABLE) && !IS_MAS_BUILD()
#include <mach-o/dyld.h>

#include "sandbox/mac/seatbelt_exec.h"  // nogncheck
#endif

extern "C" {
// abort_report_np() records the message in a special section that both the
// system CrashReporter and Crashpad collect in crash reports. Using a Crashpad
// Annotation would be preferable, but this executable cannot depend on
// Crashpad directly.
void abort_report_np(const char* fmt, ...);
}

namespace {

[[nodiscard]] bool IsEnvSet(const base::cstring_view name) {
  const char* const indicator = getenv(name.c_str());
  return indicator && *indicator;
}

#if !defined(HELPER_EXECUTABLE) && !IS_MAS_BUILD()
[[nodiscard]] bool LaunchServicesLookupDenied() {
  // On macOS 26 and later, AppKit can abort while registering NSApplication
  // if the launch environment explicitly denies access to Launch Services.
  // Leave other lookup failures to AppKit because the service name can change.
  if (__builtin_available(macOS 26.0, *)) {
    constexpr char kLaunchServicesBootstrapName[] =
        "com.apple.coreservices.launchservicesd";
    mach_port_t service = MACH_PORT_NULL;
    const kern_return_t result = bootstrap_look_up(
        bootstrap_port, kLaunchServicesBootstrapName, &service);
    if (result == KERN_SUCCESS && MACH_PORT_VALID(service))
      mach_port_deallocate(mach_task_self(), service);
    return result == BOOTSTRAP_NOT_PRIVILEGED;
  }
  return false;
}
#endif

#if defined(HELPER_EXECUTABLE)
// Helper apps only ever host child processes, which are always launched with
// --type. Started bare (for example by child_process.fork() while the
// runAsNode fuse is disabled) a helper would otherwise boot a second browser
// process out of the helper bundle, whose own children then fail to launch.
[[nodiscard]] bool HasProcessType(int argc, char* argv[]) {
  constexpr std::string_view kProcessType = "--type=";
  for (int i = 1; i < argc; ++i) {
    // SAFETY: the OS guarantees that argv holds argc entries.
    if (std::string_view(UNSAFE_BUFFERS(argv[i])).starts_with(kProcessType))
      return true;
  }
  return false;
}
#endif

#if defined(HELPER_EXECUTABLE) && !IS_MAS_BUILD()
[[noreturn]] void FatalError(const std::string errmsg) {
  if (!errmsg.empty()) {
    std::cerr << errmsg;
    abort_report_np("%s", errmsg.c_str());
  }
  abort();
}
#endif

}  // namespace

int main(int argc, char* argv[]) {
  FixStdioStreams();

  if (electron::fuses::IsRunAsNodeEnabled() && IsEnvSet(electron::kRunAsNode)) {
    return ElectronInitializeICUandStartNode(argc, argv);
  }

#if defined(HELPER_EXECUTABLE)
  if (!HasProcessType(argc, argv)) {
    std::cerr << "This is a helper executable and cannot be launched directly; "
                 "it requires a --type argument from the browser process."
              << std::endl;
    return EX_USAGE;
  }
#endif

#if defined(HELPER_EXECUTABLE) && !IS_MAS_BUILD()
  uint32_t exec_path_size = 0;
  int rv = _NSGetExecutablePath(nullptr, &exec_path_size);
  if (rv != -1) {
    FatalError("_NSGetExecutablePath: get length failed.");
  }

  auto exec_path = std::make_unique<char[]>(exec_path_size);
  rv = _NSGetExecutablePath(exec_path.get(), &exec_path_size);
  if (rv != 0) {
    FatalError("_NSGetExecutablePath: get path failed.");
  }
  sandbox::SeatbeltExecServer::CreateFromArgumentsResult seatbelt =
      sandbox::SeatbeltExecServer::CreateFromArguments(exec_path.get(), argc,
                                                       argv);
  if (seatbelt.sandbox_required) {
    if (!seatbelt.server) {
      FatalError("Failed to create seatbelt sandbox server.");
    }
    if (!seatbelt.server->InitializeSandbox()) {
      FatalError("Failed to initialize sandbox.");
    }
  }
#endif  // defined(HELPER_EXECUTABLE) && !IS_MAS_BUILD

#if !defined(HELPER_EXECUTABLE) && !IS_MAS_BUILD()
  if (LaunchServicesLookupDenied()) {
    std::cerr << "Electron cannot start because this process is denied access "
                 "to macOS Launch Services.\n";
    return EX_UNAVAILABLE;
  }
#endif

  return ElectronMain(argc, argv);
}
