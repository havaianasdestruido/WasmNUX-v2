/* Linker script for Phase-0 guest benchmark workloads (RV32, RAM at 0x80000000). */
ENTRY(_start)
MEMORY {
  RAM (rwx) : ORIGIN = 0x80000000, LENGTH = 16M
}
SECTIONS {
  .text : {
    KEEP(*(.init.entry))
    *(.text.start)
    *(.text .text.*)
  } > RAM
  .rodata : { *(.rodata .rodata.*) } > RAM
  .data : { *(.data .data.*) } > RAM
  .bss (NOLOAD) : {
    __bss_start = .;
    *(.bss .bss.*)
    *(COMMON)
    __bss_end = .;
  } > RAM
  __stack_top = ORIGIN(RAM) + 0x100000; /* 1 MiB stack/data ceiling */
}
