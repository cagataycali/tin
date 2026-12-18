// The native radio owns its callback queue. Access to the BTM node is serialized with Tin's mesh operations.
// The radio calls tick on its queue and closes the links in the returned bit mask after leaving the core.
#pragma once
#include <stdint.h>
void tin_bt_lock(void);
void tin_bt_unlock(void);
uint32_t tin_bt_tick(void);
void tin_bt_state(int status); // 0 starting, 1 on, negative off / unauthorized / unsupported
