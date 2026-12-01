// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT
//
// Static RAM of the library core with the AVR limits. run.sh compiles this for a 32-bit target:
// every type there (pointers 4 bytes, int 4 bytes, double 8 bytes, 4-byte alignment) is at least as
// large as on an ATmega328P (pointers 2, int 2, double 4, no alignment), so the number printed is an
// upper bound of what the Uno spends. The Arduino layer adds the serial adapter (a vtable pointer and
// a Stream pointer) and a few flags, counted here as 16 bytes.

#include <stdio.h>

#include "twinlet_core.h"

int main() {
  const unsigned core = (unsigned)sizeof(TwinletCore);
  const unsigned layer = 16;
  const unsigned budget = 600;
  printf("AVR profile: line buffer %d, metrics %d, commands %d; sizeof(TwinletCore) = %u on a 32-bit host "
         "(upper bound for AVR), + %u for the Arduino layer = %u of %u bytes\n",
         TW_LINE_MAX, TW_MAX_METRICS, TW_MAX_COMMANDS, core, layer, core + layer, budget);
  if (core + layer >= budget) {
    printf("FAIL: over the AVR RAM budget\n");
    return 1;
  }
  printf("ok: within the AVR RAM budget\n");
  return 0;
}
