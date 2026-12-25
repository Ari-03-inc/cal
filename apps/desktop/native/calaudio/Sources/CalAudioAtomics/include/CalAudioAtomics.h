#ifndef CAL_AUDIO_ATOMICS_H
#define CAL_AUDIO_ATOMICS_H

// The atomics AudioRingBuffer needs. Swift's own (Synchronization) start at macOS 15.

#include <stdint.h>

static inline uint64_t cal_load_acquire(const uint64_t *value) {
  return __atomic_load_n(value, __ATOMIC_ACQUIRE);
}

static inline void cal_store_release(uint64_t *value, uint64_t desired) {
  __atomic_store_n(value, desired, __ATOMIC_RELEASE);
}

static inline uint64_t cal_exchange(uint64_t *value, uint64_t desired) {
  return __atomic_exchange_n(value, desired, __ATOMIC_ACQ_REL);
}

static inline void cal_add(uint64_t *value, uint64_t amount) {
  __atomic_fetch_add(value, amount, __ATOMIC_RELAXED);
}

#endif
