/* Reset entry: set the stack, clear .bss, call main, exit via syscall93. */
  .section .init.entry, "ax"
  .globl _start
_start:
  la sp, __stack_top
  la t0, __bss_start
  la t1, __bss_end
1:
  bgeu t0, t1, 2f
  sw zero, 0(t0)
  addi t0, t0, 4
  j 1b
2:
  call main
  /* main's return value already sits in a0 */
  li a7, 93
  ecall
3:
  j 3b
