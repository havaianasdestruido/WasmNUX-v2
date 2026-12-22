/* Minimal freestanding stdio for guest benchmark workloads (WasmNUX Phase 0). */
#pragma once
#include <stddef.h>
#include <stdarg.h>
typedef struct _FILE FILE;
extern FILE *stdout;
int printf(const char *fmt, ...);
int sprintf(char *buf, const char *fmt, ...);
int snprintf(char *buf, size_t n, const char *fmt, ...);
int putchar(int c);
int scanf(const char *fmt, ...);
int puts(const char *s);
