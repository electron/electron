#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <link.h>
#if defined(__GLIBC__)
#include <malloc.h>
#endif
#include <netdb.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <time.h>
#include <unistd.h>

#if defined(__GLIBC__)

// Exported by Electron's allocator shim and relocated via DT_RELR on hidden
// RELR builds. Reading it before and after calling an interposer proves
// whether hidden RELR was still unapplied on entry and applied on exit.
// Bound via __asm__ to a separate C identifier so this does not conflict with
// glibc <= 2.33's <malloc.h> declaration of __malloc_hook as a function
// pointer, and qualified volatile so compilers cannot CSE the before/after
// loads across malloc()/realloc()/free(). If a future sysroot upgrade past
// glibc 2.34 removes __malloc_hook from Electron, the PT_LOAD ownership check
// below detects fallback to glibc's hidden compat symbol, prints "?>?", and
// explains why so the test can switch to another exported RELR-relocated
// STT_OBJECT canary.
extern void* volatile preinit_malloc_hook_canary __asm__("__malloc_hook")
    __attribute__((weak));

static void fail(int code, const char* msg) {
  if (write(STDERR_FILENO, msg, strlen(msg)) < 0) {
  }
  _exit(code);
}

static uintptr_t main_exe_base(uintptr_t phdr_addr,
                               size_t phent,
                               size_t phnum) {
  if (!phdr_addr || phent < sizeof(ElfW(Phdr))) {
    return 0;
  }
  for (size_t i = 0; i < phnum; ++i) {
    const ElfW(Phdr)* phdr = (const ElfW(Phdr)*)(phdr_addr + i * phent);
    if (phdr->p_type == PT_PHDR && phdr_addr >= phdr->p_vaddr) {
      return phdr_addr - phdr->p_vaddr;
    }
  }
  return phdr_addr >= sizeof(ElfW(Ehdr)) ? phdr_addr - sizeof(ElfW(Ehdr)) : 0;
}

static int addr_in_main_exe(uintptr_t addr,
                            uintptr_t base,
                            uintptr_t phdr_addr,
                            size_t phent,
                            size_t phnum) {
  if (!addr || !phdr_addr || phent < sizeof(ElfW(Phdr))) {
    return 0;
  }
  for (size_t i = 0; i < phnum; ++i) {
    const ElfW(Phdr)* phdr = (const ElfW(Phdr)*)(phdr_addr + i * phent);
    if (phdr->p_type == PT_LOAD) {
      const uintptr_t lo = base + phdr->p_vaddr;
      if (addr >= lo && addr - lo < phdr->p_memsz) {
        return 1;
      }
    }
  }
  return 0;
}

static const char* find_env(char** envp, const char* prefix) {
  const size_t len = strlen(prefix);
  if (!envp) {
    return NULL;
  }
  for (char** entry = envp; *entry; ++entry) {
    if (strncmp(*entry, prefix, len) == 0) {
      return *entry + len;
    }
  }
  return NULL;
}

// Linked with -Wl,-z,initfirst so glibc's loader invokes this constructor
// before any other shared library (including libglib) and before the
// executable's DT_INIT. That guarantees no prior malloc() has already applied
// hidden RELR relocations.
//
// Coverage note: the three unguarded Chromium interposers (close(),
// localtime*(), getaddrinfo()) gate their non-passthrough logic on runtime
// flags (g_is_ownership_enforced, g_am_zygote_or_renderer,
// g_getaddrinfo_discouraged) that stay false until after main(). Calling them
// here therefore exercises all reachable pre-DT_INIT code in those functions
// (short of dlsym(RTLD_NEXT, ...) returning NULL in a broken libc). If an
// upstream Chromium roll adds a new pre-DT_INIT branch that touches relocated
// data, this constructor will SIGSEGV in CI; fix by keeping that path
// relocation-free or guarding it with EnsureHiddenRelrApplied().
__attribute__((constructor)) static void preinit_interposers_ctor(int argc,
                                                                  char** argv,
                                                                  char** envp) {
  (void)argc;
  (void)argv;
  const char* mode = find_env(envp, "ELECTRON_PREINIT_CASE=");
  if (!mode) {
    return;
  }

  const uintptr_t phdr_addr = getauxval(AT_PHDR);
  const size_t phent = getauxval(AT_PHENT);
  const size_t phnum = getauxval(AT_PHNUM);
  const uintptr_t base = main_exe_base(phdr_addr, phent, phnum);
  const int has_canary = addr_in_main_exe(
      (uintptr_t)&preinit_malloc_hook_canary, base, phdr_addr, phent, phnum);
  const uintptr_t before =
      has_canary ? (uintptr_t)preinit_malloc_hook_canary : 0;

  if (strcmp(mode, "close") == 0) {
    errno = 0;
    if (close(-1) != -1 || errno != EBADF) {
      fail(10, "preinit-interposers: close(-1) did not return -1/EBADF\n");
    }
  } else if (strcmp(mode, "localtime") == 0) {
    time_t epoch = 1700000000;
    struct tm tm_val;
    if (!localtime_r(&epoch, &tm_val) || tm_val.tm_year < 100) {
      fail(11, "preinit-interposers: localtime_r() failed\n");
    }
  } else if (strcmp(mode, "getaddrinfo") == 0) {
    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_flags = AI_NUMERICHOST;
    struct addrinfo* res = NULL;
    if (getaddrinfo("127.0.0.1", NULL, &hints, &res) != 0 || !res) {
      fail(12, "preinit-interposers: getaddrinfo(127.0.0.1) failed\n");
    }
    freeaddrinfo(res);
  } else if (strcmp(mode, "setenv") == 0) {
    if (setenv("ELECTRON_PREINIT_TEST", "1", 1) != 0) {
      fail(13, "preinit-interposers: setenv() failed\n");
    }
    const char* val = getenv("ELECTRON_PREINIT_TEST");
    if (!val || strcmp(val, "1") != 0) {
      fail(14, "preinit-interposers: getenv() after setenv() failed\n");
    }
    if (unsetenv("ELECTRON_PREINIT_TEST") != 0) {
      fail(15, "preinit-interposers: unsetenv() failed\n");
    }
  } else if (strcmp(mode, "mallinfo") == 0) {
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
    volatile struct mallinfo mi = mallinfo();
    (void)mi;
#pragma GCC diagnostic pop
  } else if (strcmp(mode, "malloc") == 0) {
    char* p = (char*)malloc(64);
    __asm__ volatile("" : "+r"(p) : : "memory");
    if (!p) {
      fail(16, "preinit-interposers: malloc(64) failed\n");
    }
    memset(p, 0x42, 64);
    __asm__ volatile("" : "+r"(p) : : "memory");
    p = (char*)realloc(p, 128);
    __asm__ volatile("" : "+r"(p) : : "memory");
    if (!p) {
      fail(17, "preinit-interposers: realloc(128) failed\n");
    }
    free(p);
  } else {
    fail(18, "preinit-interposers: unknown ELECTRON_PREINIT_CASE\n");
  }

  char msg[4];
  if (!has_canary) {
    static const char kNoCanary[] =
        "preinit-interposers: __malloc_hook canary is absent (likely removed "
        "by a glibc/PartitionAlloc update); pick another exported "
        "RELR-relocated STT_OBJECT canary\n";
    if (write(STDERR_FILENO, kNoCanary, sizeof(kNoCanary) - 1) < 0) {
    }
    msg[0] = '?';
    msg[1] = '>';
    msg[2] = '?';
    msg[3] = '\n';
  } else {
    const uintptr_t after = (uintptr_t)preinit_malloc_hook_canary;
    msg[0] = (before >= base && base != 0) ? '1' : '0';
    msg[1] = '>';
    msg[2] = (after >= base && base != 0) ? '1' : '0';
    msg[3] = '\n';
  }
  if (write(STDOUT_FILENO, msg, sizeof(msg)) != (ssize_t)sizeof(msg)) {
    fail(19, "preinit-interposers: write(stdout) failed\n");
  }
}

#endif  // defined(__GLIBC__)
