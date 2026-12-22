#pragma once
#include <stddef.h>
void *malloc(size_t n);
void free(void *p);
void exit(int code) __attribute__((noreturn));
int abs(int x);
long labs(long x);
int atoi(const char *s);
void qsort(void *base, size_t n, size_t sz, int (*cmp)(const void *, const void *));
