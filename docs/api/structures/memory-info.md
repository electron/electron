# MemoryInfo Object

* `workingSetSize` Integer - The amount of memory currently pinned to actual physical RAM.
* `peakWorkingSetSize` Integer - The maximum amount of memory that has ever been pinned
  to actual physical RAM.
* `privateBytes` Integer (optional) _Windows_ - The amount of memory not shared by other processes, such as
  JS heap or HTML content.
* `physicalFootprint` Integer (optional) _macOS_ - The process's physical footprint, which Activity Monitor
  shows as Memory. Unlike `workingSetSize`, it includes memory the system charges to the process without
  mapping it, such as the GPU process's IOSurface and graphics memory.

Note that all statistics are reported in Kilobytes.
