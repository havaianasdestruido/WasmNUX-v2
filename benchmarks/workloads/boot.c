/*
 * Phase-0 boot probe: prints one banner byte-stream over the UART and exits.
 *
 * The harness times machine construction -> first UART byte ("first byte")
 * and -> exit ("to exit"), which is the engine-side boot overhead available
 * before a real guest kernel exists (ROADMAP boot-time probes; the Debian
 * boot probes are Phase 1).
 */
#include <stdint.h>

#define UART_BASE 0x10000000u

static void puts_uart(const char *s) {
  while (*s) *(volatile uint8_t *)UART_BASE = (uint8_t)*s++;
}

int main(void) {
  puts_uart("wasmnux boot probe\n");
  return 0;
}
