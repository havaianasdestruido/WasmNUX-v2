/*
 * Freestanding C runtime for Phase-0 guest benchmark workloads.
 *
 * - libc subset used by CoreMark / Dhrystone / probes
 * - UART output at QEMU-virt 0x10000000 (the machine model WasmNUX targets)
 * - timing from the cycle CSR (the engine advances mcycle with minstret)
 * - exit via the Linux exit syscall (a7=93), the convention core/test uses
 *
 * Printed benchmark rates are guest-cycle based and only indicative; the
 * harness times every run from the outside and that number is authoritative.
 */
#include <stddef.h>
#include <stdint.h>
#include <stdarg.h>
#include <stdio.h>
#include <time.h>
#include <string.h>
#include <stdlib.h>
#include <sys/times.h>

#define UART_BASE 0x10000000u

static void uart_putc(char c) {
  *(volatile uint8_t *)UART_BASE = (uint8_t)c;
}


static inline uint32_t rdcycle(void) {
  uint32_t c;
  __asm__ volatile("csrr %0, cycle" : "=r"(c));
  return c;
}

/* ---- memory ---- */
void *memcpy(void *d, const void *s, size_t n) {
  unsigned char *dd = d;
  const unsigned char *ss = s;
  while (n--) *dd++ = *ss++;
  return d;
}
void *memmove(void *d, const void *s, size_t n) {
  unsigned char *dd = d;
  const unsigned char *ss = s;
  if (dd < ss) while (n--) *dd++ = *ss++;
  else { dd += n; ss += n; while (n--) *--dd = *--ss; }
  return d;
}
void *memset(void *d, int c, size_t n) {
  unsigned char *dd = d;
  while (n--) *dd++ = (unsigned char)c;
  return d;
}
int memcmp(const void *a, const void *b, size_t n) {
  const unsigned char *aa = a, *bb = b;
  for (; n--; aa++, bb++) if (*aa != *bb) return *aa - *bb;
  return 0;
}

/* ---- strings ---- */
size_t strlen(const char *s) { size_t n = 0; while (s[n]) n++; return n; }
int strcmp(const char *a, const char *b) {
  while (*a && *a == *b) { a++; b++; }
  return (unsigned char)*a - (unsigned char)*b;
}
int strncmp(const char *a, const char *b, size_t n) {
  for (; n; n--, a++, b++) {
    if (*a != *b) return (unsigned char)*a - (unsigned char)*b;
    if (!*a) break;
  }
  return 0;
}
char *strcpy(char *d, const char *s) { char *o = d; while ((*d++ = *s++)) {} return o; }
char *strncpy(char *d, const char *s, size_t n) {
  char *o = d;
  while (n && (*d = *s)) { d++; s++; n--; }
  while (n--) *d++ = 0;
  return o;
}
char *strcat(char *d, const char *s) { char *o = d; while (*d) d++; strcpy(d, s); return o; }
char *strchr(const char *s, int c) {
  for (;; s++) { if (*s == (char)c) return (char *)s; if (!*s) return 0; }
}
char *strstr(const char *h, const char *n) {
  size_t ln = strlen(n);
  for (; *h; h++) if (!strncmp(h, n, ln)) return (char *)h;
  return 0;
}

/* ---- stdlib ---- */
int abs(int x) { return x < 0 ? -x : x; }
long labs(long x) { return x < 0 ? -x : x; }
int atoi(const char *s) {
  int v = 0, neg = 0;
  if (*s == '-') { neg = 1; s++; }
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  return neg ? -v : v;
}

/* bump allocator: benchmarks are single-shot runs, never freed mid-flight */
static unsigned char heap[1 << 20];
static size_t heap_used;
void *malloc(size_t n) {
  n = (n + 15u) & ~15u;
  if (heap_used + n > sizeof(heap)) return 0;
  void *p = heap + heap_used;
  heap_used += n;
  return p;
}
void free(void *p) { (void)p; }

void exit(int code) {
  register long a7 __asm__("a7") = 93;
  register long a0 __asm__("a0") = code;
  __asm__ volatile("ecall" : : "r"(a7), "r"(a0) : "memory");
  __builtin_unreachable();
}

/* ---- stdio (tiny) ---- */
static void out_str(const char *s) { while (*s) uart_putc(*s++); }
static void out_uint(unsigned long v, unsigned base, int width, char pad) {
  char buf[24];
  int i = 0;
  do { int d = (int)(v % base); buf[i++] = (char)(d < 10 ? '0' + d : 'a' + d - 10); v /= base; } while (v);
  while (i < width && i < (int)sizeof(buf)) buf[i++] = pad;
  while (i--) uart_putc(buf[i]);
}
static void out_int(long v, int width, char pad) {
  if (v < 0) { uart_putc('-'); v = -v; }
  out_uint((unsigned long)v, 10, width, pad);
}
static int format(char *dst, size_t dstn, const char *fmt, va_list ap, int uart) {
  size_t di = 0;
  for (; *fmt; fmt++) {
    if (*fmt != '%') {
      if (uart) uart_putc(*fmt);
      else if (dst && di + 1 < dstn) dst[di++] = *fmt;
      continue;
    }
    fmt++;
    char pad = ' ';
    int width = 0, lng = 0;
    if (*fmt == '0') { pad = '0'; fmt++; }
    while (*fmt >= '0' && *fmt <= '9') width = width * 10 + (*fmt++ - '0');
    while (*fmt == 'l') { lng++; fmt++; }
    switch (*fmt) {
      case 'd': case 'i': {
        long v = lng ? va_arg(ap, long) : va_arg(ap, int);
        /* route through a scratch so dst and uart share code */
        char tmp[24]; int ti = 0;
        unsigned long u; int neg = 0;
        if (v < 0) { neg = 1; u = (unsigned long)(-v); } else u = (unsigned long)v;
        do { int d = (int)(u % 10); tmp[ti++] = (char)('0' + d); u /= 10; } while (u);
        if (neg) tmp[ti++] = '-';
        while (ti < width) tmp[ti++] = pad;
        while (ti--) { if (uart) uart_putc(tmp[ti]); else if (dst && di + 1 < dstn) dst[di++] = tmp[ti]; }
        break;
      }
      case 'u': case 'x': case 'X': case 'p': {
        unsigned long v = lng ? va_arg(ap, unsigned long) : va_arg(ap, unsigned);
        unsigned base = (*fmt == 'u') ? 10 : 16;
        char tmp[24]; int ti = 0;
        do { int d = (int)(v % base); tmp[ti++] = (char)(d < 10 ? '0' + d : (char)((*fmt == 'X' ? 'A' : 'a') + d - 10)); v /= base; } while (v);
        while (ti < width) tmp[ti++] = pad;
        while (ti--) { if (uart) uart_putc(tmp[ti]); else if (dst && di + 1 < dstn) dst[di++] = tmp[ti]; }
        break;
      }
      case 'c': {
        char c = (char)va_arg(ap, int);
        if (uart) uart_putc(c); else if (dst && di + 1 < dstn) dst[di++] = c;
        break;
      }
      case 's': {
        const char *s = va_arg(ap, const char *);
        if (!s) s = "(null)";
        while (*s) { if (uart) uart_putc(*s); else if (dst && di + 1 < dstn) dst[di++] = *s; s++; }
        break;
      }
      case 'g': case 'f': {
        /* only used for CoreMark's summary line; print as integer part */
        double v = va_arg(ap, double);
        if (v < 0) { if (uart) uart_putc('-'); else if (dst && di + 1 < dstn) dst[di++] = '-'; v = -v; }
        unsigned long ip = (unsigned long)v;
        char tmp[24]; int ti = 0;
        do { tmp[ti++] = (char)('0' + ip % 10); ip /= 10; } while (ip);
        while (ti--) { if (uart) uart_putc(tmp[ti]); else if (dst && di + 1 < dstn) dst[di++] = tmp[ti]; }
        break;
      }
      case '%':
        if (uart) uart_putc('%'); else if (dst && di + 1 < dstn) dst[di++] = '%';
        break;
      default:
        break;
    }
  }
  if (dst && dstn) dst[di < dstn ? di : dstn - 1] = 0;
  return (int)di;
}

int printf(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  int n = format(0, 0, fmt, ap, 1);
  va_end(ap);
  return n;
}
int putchar(int c) { uart_putc((char)c); return c; }
int puts(const char *s) { out_str(s); uart_putc('\n'); return 0; }
int sprintf(char *buf, const char *fmt, ...) {
  va_list ap; va_start(ap, fmt);
  int n = format(buf, (size_t)-1, fmt, ap, 0);
  va_end(ap); return n;
}
int snprintf(char *buf, size_t n, const char *fmt, ...) {
  va_list ap; va_start(ap, fmt);
  int r = format(buf, n, fmt, ap, 0);
  va_end(ap); return r;
}
FILE *stdout;

/* ---- scanf: digits from the UART RX FIFO (the harness feeds input) ---- */
static int uart_poll_ready(void) {
  return (*(volatile uint8_t *)(UART_BASE + 5u) & 0x01u) != 0;
}
static int uart_getc(void) {
  while (!uart_poll_ready()) {}
  return (int)*(volatile uint8_t *)UART_BASE;
}
int scanf(const char *fmt, ...) {
  (void)fmt;
  __builtin_va_list ap;
  __builtin_va_start(ap, fmt);
  int *out = __builtin_va_arg(ap, int *);
  __builtin_va_end(ap);
  int v = 0, got = 0, neg = 0;
  for (;;) {
    int c = uart_getc();
    if (c == '\r') continue;
    if (c == '\n') break;
    if (c == '-' && !got) { neg = 1; continue; }
    if (c < '0' || c > '9') continue;
    v = v * 10 + (c - '0');
    got = 1;
  }
  if (out) *out = neg ? -v : v;
  return got;
}

/* ---- ctype ---- */
int isspace(int c) { return c == ' ' || (c >= '\t' && c <= '\r'); }
int isdigit(int c) { return c >= '0' && c <= '9'; }
int isalpha(int c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
int isalnum(int c) { return isalpha(c) || isdigit(c); }
int toupper(int c) { return (c >= 'a' && c <= 'z') ? c - 32 : c; }
int tolower(int c) { return (c >= 'A' && c <= 'Z') ? c + 32 : c; }
int isprint(int c) { return c >= 0x20 && c < 0x7f; }

/* ---- math (only what cvt.c / tiny formatting needs) ---- */
double modf(double x, double *ip) {
  long i = (long)x;
  if (x < 0 && (double)i != x) i--;
  *ip = (double)i;
  return x - (double)i;
}
double floor(double x) { double i; modf(x, &i); return (x < 0 && i != x) ? i - 1 : i; }
double fabs(double x) { return x < 0 ? -x : x; }
double pow(double b, double e) {
  double r = 1.0;
  long n = (long)e;
  if (n < 0) { n = -n; b = 1.0 / b; }
  while (n--) r *= b;
  return r;
}

/* ---- time ---- */
clock_t clock(void) { return (clock_t)rdcycle(); }
time_t time(time_t *t) { time_t v = (time_t)rdcycle(); if (t) *t = v; return v; }
clock_t times(struct tms *buf) {
  clock_t v = (clock_t)rdcycle();
  if (buf) { buf->tms_utime = v; buf->tms_stime = 0; buf->tms_cutime = 0; buf->tms_cstime = 0; }
  return v;
}

/* qsort: simple insertion sort - benchmark inputs are tiny */
void qsort(void *base, size_t n, size_t sz, int (*cmp)(const void *, const void *)) {
  unsigned char *b = base;
  unsigned char tmp[64];
  for (size_t i = 1; i < n; i++)
    for (size_t j = i; j > 0 && cmp(b + (j - 1) * sz, b + j * sz) > 0; j--) {
      memcpy(tmp, b + j * sz, sz);
      memcpy(b + j * sz, b + (j - 1) * sz, sz);
      memcpy(b + (j - 1) * sz, tmp, sz);
    }
}
