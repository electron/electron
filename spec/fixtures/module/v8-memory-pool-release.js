// Run with --expose-gc and a short --memory-pool-timeout. Frees a large heap,
// then idles until V8's memory pool returns the freed pages to the OS.
const v8 = require('node:v8');

const deadline = Date.now() + Number(process.argv[2]);
const heapSize = () => v8.getHeapStatistics().total_physical_size;

let objects = [];
for (let i = 0; i < 1_000_000; i++) objects.push({ a: i, b: `x${i}`, c: [i, i + 1] });
const heapLive = heapSize();
objects = null;
globalThis.gc({ type: 'major', execution: 'sync' });
const heapFreed = heapLive - heapSize();
const rssAfterGC = process.memoryUsage.rss();

const timer = setInterval(() => {
  const rssReleased = rssAfterGC - process.memoryUsage.rss();
  if (rssReleased > heapFreed / 2 || Date.now() > deadline) {
    clearInterval(timer);
    process.stdout.write(JSON.stringify({ heapFreed, rssReleased }));
  }
}, 100);
