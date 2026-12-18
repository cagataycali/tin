// wasm2c's linear memories (its wasm-rt-mem-impl.c, included below under other names), plus one memory a server
// worker recycles between requests.
//
// A native server runs every request on a fresh instance (abi.c handle). Its memory used to be a fresh mapping each
// time: an 8 GiB reservation mapped, made writable, faulted in page by page, then unmapped. Under load that was most of
// a request's CPU, and it does not scale: every worker queues on the kernel's VM locks. Now the worker keeps the one
// mapping. Before the next instance takes it, every byte the request may have written is zeroed in place: from 0 to
// the top of Tin's heap (the module's `tin_heap`, src/wasi.ts linkWasi). Nothing above that top was ever written:
// the shim's stack, data and statics and Tin's data lie below the heap, and every byte a request writes on the heap
// lies below its top. A memory that grew gives back what it grew by (fresh, unreadable pages, as a new reservation
// has). So the next instance sees exactly the bytes a new memory would hold, and instantiation then writes the data
// segments into it as before.
//
// A request whose heap reached past RECYCLE_MAX gets a fresh mapping next time, as before: zeroing that much costs
// more than mapping anew. Programs that are not servers never recycle.

#include <stdint.h>
#include <string.h>
#include <sys/mman.h>

#define wasm_rt_allocate_memory tin_os_allocate_memory
#define wasm_rt_free_memory tin_os_free_memory
#include "wasm-rt-mem-impl.c"
#undef wasm_rt_allocate_memory
#undef wasm_rt_free_memory

#define RECYCLE_MAX ((uint64_t)8 << 20)

// set by the host (abi.c): recycle the next freed memory, whose bytes from tin_mem_dirty up are all zero
int tin_mem_recycle;
uint64_t tin_mem_dirty = UINT64_MAX;

static wasm_rt_memory_t kept;   // zero, at its first size; kept.data NULL: none
static uint8_t* current;        // the memory allocated last, and its first size in pages
static uint64_t current_pages;

void wasm_rt_allocate_memory(wasm_rt_memory_t* memory, uint64_t initial_pages, uint64_t max_pages, bool is64, uint32_t page_size) {
  if (kept.data && kept.pages == initial_pages && kept.max_pages == max_pages && kept.is64 == is64 && kept.page_size == page_size) {
    *memory = kept;
    kept.data = NULL;
  } else {
    tin_os_allocate_memory(memory, initial_pages, max_pages, is64, page_size);
  }
  current = memory->data;
  current_pages = initial_pages;
}

void wasm_rt_free_memory(wasm_rt_memory_t* memory) {
  uint64_t dirty = tin_mem_dirty < memory->size ? tin_mem_dirty : memory->size;
  tin_mem_dirty = UINT64_MAX;
#if WASM_RT_USE_MMAP
  uint64_t first = current_pages * memory->page_size;
  if (tin_mem_recycle && !kept.data && memory->data == current && wasm_rt_memory_is_default32(memory) && dirty <= RECYCLE_MAX && first <= memory->size) {
    memset((void*)memory->data, 0, dirty < first ? dirty : first);
    // grown: what it grew by becomes a fresh reservation again (zero, unreadable until a grow makes it readable)
    if (memory->size > first &&
        mmap((void*)(memory->data + first), memory->size - first, PROT_NONE, MAP_FIXED | MAP_PRIVATE | MAP_ANON, -1, 0) == MAP_FAILED) {
      tin_os_free_memory(memory);
      return;
    }
    memory->size = first;
    memory->pages = current_pages;
    kept = *memory;
    return;
  }
#endif
  tin_os_free_memory(memory);
}
