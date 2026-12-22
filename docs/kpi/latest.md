# WasmNUX benchmark report

```
date     2026-12-22T17:38:25.003Z
runtime  node 22.22.3 on linux/x64, 2 cpus, 3940 MB
git      arena/c873613f-wasmnux-v2@504a647 (dirty)
wasm     threads, atomics, atomicWait, simd, bulkMemory, memory64, tailCalls, exceptions, sharedGrowable
         crossOriginIsolated=null isWorker=false isNode=true
```

## jit

| case        | variant               | best ms | median ms | range / median | metric      |  value | vs ref | instructions |
| ----------- | --------------------- | ------: | --------: | -------------: | ----------- | -----: | -----: | -----------: |
| arith-loop  | interpreter           |   259.4 |     265.9 |           8.3% | median MIPS |   30.1 |  x1.00 |      8000006 |
| arith-loop  | jit globals/trap      |     9.0 |      10.8 |          66.1% | median MIPS |  737.8 | x24.52 |      8000006 |
| arith-loop  | jit globals/trap +opt |     9.4 |      10.1 |          65.0% | median MIPS |  788.3 | x26.20 |      8000006 |
| arith-loop  | jit globals/inline    |     7.7 |      10.1 |          61.9% | median MIPS |  789.1 | x26.22 |      8000006 |
| arith-loop  | jit memory/inline     |     4.9 |       5.1 |          81.9% | median MIPS | 1572.0 | x52.24 |      8000006 |
| arith-loop  | jit tail-chain        |     9.0 |       9.3 |          47.1% | median MIPS |  860.4 | x28.59 |      8000006 |
| memory-copy | interpreter           |   171.1 |     175.0 |           3.4% | median MIPS |   20.6 |  x1.00 |      3597799 |
| memory-copy | jit globals/trap      |     4.0 |       5.7 |          95.7% | median MIPS |  631.1 | x30.69 |      3597799 |
| memory-copy | jit globals/trap +opt |     4.0 |       4.3 |          84.1% | median MIPS |  841.9 | x40.94 |      3597799 |
| memory-copy | jit globals/inline    |     3.7 |       3.9 |         125.8% | median MIPS |  916.0 | x44.55 |      3597799 |
| memory-copy | jit memory/inline     |     2.2 |       2.2 |         182.9% | median MIPS | 1606.3 | x78.12 |      3597799 |
| memory-copy | jit tail-chain        |     4.0 |       4.8 |          69.1% | median MIPS |  747.5 | x36.35 |      3597799 |
| divmod      | interpreter           |   247.1 |     248.8 |           3.2% | median MIPS |   32.2 |  x1.00 |      8000010 |
| divmod      | jit globals/trap      |     9.1 |       9.5 |          42.8% | median MIPS |  841.2 | x26.16 |      8000010 |
| divmod      | jit globals/trap +opt |     9.1 |      10.1 |          50.6% | median MIPS |  795.2 | x24.73 |      8000010 |
| divmod      | jit globals/inline    |     7.9 |       9.0 |          66.8% | median MIPS |  884.2 | x27.49 |      8000010 |
| divmod      | jit memory/inline     |     5.0 |       5.3 |         109.9% | median MIPS | 1503.1 | x46.74 |      8000010 |
| divmod      | jit tail-chain        |     9.2 |       9.6 |          55.4% | median MIPS |  837.6 | x26.05 |      8000010 |
| branchy     | interpreter           |   168.2 |     169.3 |           3.7% | median MIPS |   30.1 |  x1.00 |      5100215 |
| branchy     | jit globals/trap      |     9.6 |      10.0 |          54.2% | median MIPS |  512.6 | x17.01 |      5100215 |
| branchy     | jit globals/trap +opt |     9.5 |       9.8 |          62.8% | median MIPS |  520.3 | x17.27 |      5100215 |
| branchy     | jit globals/inline    |     6.9 |       7.7 |          87.4% | median MIPS |  658.4 | x21.85 |      5100215 |
| branchy     | jit memory/inline     |     6.4 |       6.5 |          67.0% | median MIPS |  784.5 | x26.03 |      5100215 |
| branchy     | jit tail-chain        |     9.5 |      10.0 |         121.3% | median MIPS |  509.3 | x16.90 |      5100215 |
| calls       | interpreter           |   124.9 |     128.9 |           4.5% | median MIPS |   18.6 |  x1.00 |      2400786 |
| calls       | jit globals/trap      |    15.8 |      17.9 |          23.8% | median MIPS |  134.4 |  x7.22 |      2400786 |
| calls       | jit globals/trap +opt |    15.9 |      17.1 |          26.0% | median MIPS |  140.6 |  x7.55 |      2400786 |
| calls       | jit globals/inline    |    15.4 |      16.9 |          56.0% | median MIPS |  142.3 |  x7.64 |      2400786 |
| calls       | jit memory/inline     |    11.8 |      16.1 |          99.1% | median MIPS |  149.1 |  x8.00 |      2400786 |
| calls       | jit tail-chain        |    15.9 |      18.5 |          90.8% | median MIPS |  129.7 |  x6.96 |      2400786 |
| atomics     | interpreter           |   213.5 |     216.1 |           3.2% | median MIPS |   23.1 |  x1.00 |      5000008 |
| atomics     | jit globals/trap      |    12.0 |      14.9 |          41.2% | median MIPS |  335.2 | x14.49 |      5000008 |
| atomics     | jit globals/trap +opt |    12.8 |      15.1 |          41.2% | median MIPS |  330.3 | x14.27 |      5000008 |
| atomics     | jit globals/inline    |    11.9 |      12.0 |           8.1% | median MIPS |  416.1 | x17.98 |      5000008 |
| atomics     | jit memory/inline     |    11.4 |      11.8 |          49.1% | median MIPS |  422.3 | x18.25 |      5000008 |
| atomics     | jit tail-chain        |    11.7 |      12.2 |           9.8% | median MIPS |  411.3 | x17.77 |      5000008 |
| matrix      | interpreter           |    62.4 |      66.5 |          11.2% | median MIPS |   22.4 |  x1.00 |      1490047 |
| matrix      | jit globals/trap      |     2.0 |       2.1 |         101.8% | median MIPS |  703.1 | x31.39 |      1490047 |
| matrix      | jit globals/trap +opt |     2.0 |       2.2 |         200.1% | median MIPS |  688.2 | x30.73 |      1490047 |
| matrix      | jit globals/inline    |     1.8 |       2.0 |         227.1% | median MIPS |  759.6 | x33.92 |      1490047 |
| matrix      | jit memory/inline     |     1.0 |       1.2 |         103.9% | median MIPS | 1288.7 | x57.54 |      1490047 |
| matrix      | jit tail-chain        |     2.2 |       2.4 |         211.7% | median MIPS |  617.9 | x27.59 |      1490047 |
| device-poll | interpreter           |     4.4 |       4.7 |         126.4% | median MIPS |   21.5 |  x1.00 |       100007 |
| device-poll | jit globals/trap      |     9.4 |       9.9 |          83.6% | median MIPS |   10.1 |  x0.47 |       100007 |
| device-poll | jit globals/trap +opt |     9.4 |      12.1 |          78.9% | median MIPS |    8.2 |  x0.38 |       100007 |
| device-poll | jit globals/inline    |     9.2 |      10.9 |          69.3% | median MIPS |    9.2 |  x0.43 |       100007 |
| device-poll | jit memory/inline     |     9.0 |       9.7 |         135.7% | median MIPS |   10.4 |  x0.48 |       100007 |
| device-poll | jit tail-chain        |     9.4 |      12.4 |          97.3% | median MIPS |    8.1 |  x0.38 |       100007 |

<details><summary>JIT compile cost</summary>

| case        | variant               | regions | blocks | wasm bytes | compile ms | instantiate ms |
| ----------- | --------------------- | ------: | -----: | ---------: | ---------: | -------------: |
| arith-loop  | jit globals/trap      |       1 |      2 |        730 |       0.21 |           1.45 |
| arith-loop  | jit globals/trap +opt |       1 |      2 |        730 |       0.13 |           6.13 |
| arith-loop  | jit globals/inline    |       1 |      2 |        709 |       0.22 |           0.14 |
| arith-loop  | jit memory/inline     |       1 |      2 |        383 |       0.08 |           0.06 |
| arith-loop  | jit tail-chain        |       1 |      2 |        746 |       0.18 |           0.10 |
| memory-copy | jit globals/trap      |       1 |      8 |       1242 |       0.26 |           0.09 |
| memory-copy | jit globals/trap +opt |       1 |      8 |       1242 |       0.17 |           0.08 |
| memory-copy | jit globals/inline    |       1 |      8 |       1173 |       0.28 |           0.09 |
| memory-copy | jit memory/inline     |       1 |      8 |       1201 |       0.14 |           0.05 |
| memory-copy | jit tail-chain        |       1 |      8 |       1258 |       0.21 |           0.08 |
| divmod      | jit globals/trap      |       1 |      2 |        790 |       0.12 |           0.06 |
| divmod      | jit globals/trap +opt |       1 |      2 |        790 |       0.13 |           0.08 |
| divmod      | jit globals/inline    |       1 |      2 |        769 |       0.19 |           0.07 |
| divmod      | jit memory/inline     |       1 |      2 |        513 |       0.11 |           0.04 |
| divmod      | jit tail-chain        |       1 |      2 |        806 |       0.13 |           0.09 |
| branchy     | jit globals/trap      |       1 |      5 |        920 |       0.17 |           0.10 |
| branchy     | jit globals/trap +opt |       1 |      5 |        920 |       0.14 |           0.09 |
| branchy     | jit globals/inline    |       1 |      5 |        851 |       0.14 |           0.11 |
| branchy     | jit memory/inline     |       1 |      5 |        601 |       0.13 |           0.04 |
| branchy     | jit tail-chain        |       1 |      5 |        936 |       0.19 |           0.07 |
| calls       | jit globals/trap      |       4 |     10 |       3478 |       0.40 |           0.19 |
| calls       | jit globals/trap +opt |       4 |     10 |       3478 |       0.37 |           0.18 |
| calls       | jit globals/inline    |       4 |     10 |       3578 |       0.61 |           0.30 |
| calls       | jit memory/inline     |       4 |     10 |       2610 |       0.24 |           0.17 |
| calls       | jit tail-chain        |       4 |     10 |       3542 |       0.34 |           0.23 |
| atomics     | jit globals/trap      |       1 |      2 |        803 |       0.46 |           0.14 |
| atomics     | jit globals/trap +opt |       1 |      2 |        803 |       0.23 |           0.13 |
| atomics     | jit globals/inline    |       1 |      2 |        806 |       0.14 |           0.09 |
| atomics     | jit memory/inline     |       1 |      2 |        512 |       0.08 |           0.04 |
| atomics     | jit tail-chain        |       1 |      2 |        819 |       0.13 |           0.09 |
| matrix      | jit globals/trap      |       1 |      6 |       1065 |       0.12 |           0.06 |
| matrix      | jit globals/trap +opt |       1 |      6 |       1065 |       0.12 |           0.08 |
| matrix      | jit globals/inline    |       1 |      6 |       1004 |       0.12 |           0.07 |
| matrix      | jit memory/inline     |       1 |      6 |        920 |       0.10 |           0.06 |
| matrix      | jit tail-chain        |       1 |      6 |       1081 |       0.12 |           0.10 |
| device-poll | jit globals/trap      |       2 |      8 |       1761 |       0.39 |           0.26 |
| device-poll | jit globals/trap +opt |       2 |      8 |       1761 |       2.19 |           0.22 |
| device-poll | jit globals/inline    |       2 |      8 |       1691 |       1.73 |           0.15 |
| device-poll | jit memory/inline     |       2 |      8 |       1111 |       0.12 |           0.09 |
| device-poll | jit tail-chain        |       2 |      8 |       1793 |       0.44 |           0.21 |

</details>

## wasm

| case           | variant                     | best ms | median ms | range / median | metric                           | value | vs ref |                                                                                                                                                                                                                                  instructions |
| -------------- | --------------------------- | ------: | --------: | -------------: | -------------------------------- | ----: | -----: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| features       | probe                       |   0.172 |     0.208 |         104.7% | probe ms (lower better)          |  0.17 |  x1.00 |                                                                                                                                                                                                                                             1 |
| features       | probe                       |         |           |                |                                  |       |        | threads=true sharedMemoryGrowable=true atomics=true atomicWait=true simd=true bulkMemory=true memory64=true tailCalls=true exceptions=true maxMemory32Pages=65536 maxSharedMemoryPages=65536 hardwareConcurrency=2 isWorker=false isNode=true |
| memory-reserve | 4 GiB max, 1 page committed |   0.007 |     0.009 |         110.5% | reserve ms (lower better)        | 0.007 |  x1.00 |                                                                                                                                                                                                                                         65536 |
| memory-reserve | 4 GiB max, shared           |   0.007 |     0.009 |         324.0% | reserve ms (lower better)        | 0.007 |  x1.01 |                                                                                                                                                                                                                                         65536 |
| memory-reserve | 256 MiB committed           |   0.012 |     0.382 |        4326.6% | reserve ms (lower better)        | 0.012 |  x1.64 |                                                                                                                                                                                                                                          4096 |
| memory-reserve | 256 MiB committed, shared   |   0.008 |     0.011 |          67.0% | reserve ms (lower better)        | 0.008 |  x1.07 |                                                                                                                                                                                                                                          4096 |
| memory-reserve | 4 GiB max, 1 page committed |         |           |                |                                  |       |        |                                                                                                                                                                                                ok=true initialPages=1 requestedMaxPages=65536 |
| memory-reserve | 4 GiB max, shared           |         |           |                |                                  |       |        |                                                                                                                                                                                                ok=true initialPages=1 requestedMaxPages=65536 |
| memory-reserve | 256 MiB committed           |         |           |                |                                  |       |        |                                                                                                                                                                                              ok=true initialPages=4096 requestedMaxPages=4096 |
| memory-reserve | 256 MiB committed, shared   |         |           |                |                                  |       |        |                                                                                                                                                                                              ok=true initialPages=4096 requestedMaxPages=4096 |
| module-compile | 256 instructions            |   0.006 |     0.008 |         381.9% | compile ms (lower better)        | 0.006 |  x1.00 |                                                                                                                                                                                                                                           256 |
| module-compile | 4096 instructions           |   0.010 |     0.015 |         278.2% | compile ms (lower better)        | 0.010 |  x1.59 |                                                                                                                                                                                                                                          4096 |
| module-compile | 32768 instructions          |   0.035 |     0.071 |          91.1% | compile ms (lower better)        | 0.035 |  x5.41 |                                                                                                                                                                                                                                         32768 |
| module-compile | 256 instructions            |         |           |                |                                  |       |        |                                                                                                                                                                                                              moduleBytes=936 nsPerInsn=31.797 |
| module-compile | 4096 instructions           |         |           |                |                                  |       |        |                                                                                                                                                                                                             moduleBytes=14376 nsPerInsn=3.382 |
| module-compile | 32768 instructions          |         |           |                |                                  |       |        |                                                                                                                                                                                                            moduleBytes=114730 nsPerInsn=2.565 |
| atomics-micro  | micro x1000000              |    35.2 |      36.3 |           6.1% | wasm atomic ns/op (lower better) | 11.23 |  x1.00 |                                                                                                                                                                                                                                       1000000 |
| atomics-micro  | micro x1000000              |         |           |                |                                  |       |        |                                                                                                                                                     jsAtomicsAddNs=11.386 jsCmpxchgNs=12.199 wasmAtomicAddNs=11.23 wasmPlainStoreLoadNs=0.295 |

## baseline

| case       | variant                                              | best ms | median ms | range / median | metric      | value | vs ref |                                                        instructions |
| ---------- | ---------------------------------------------------- | ------: | --------: | -------------: | ----------- | ----: | -----: | ------------------------------------------------------------------: |
| arith-loop | interpreter (ours)                                   |   247.5 |     248.1 |           3.4% | median MIPS |  32.2 |  x1.00 |                                                             8000006 |
| arith-loop | jit globals/trap (ours)                              |     9.0 |      10.3 |         172.1% | median MIPS | 777.7 | x24.12 |                                                             8000006 |
| arith-loop | 8086emu 1.5.1 (unverified; no throughput comparison) |    63.9 |      64.3 |          19.3% | median MIPS |     - |      - |                                                                   - |
| arith-loop | interpreter (ours)                                   |         |           |                |             |       |        |                          result=-1188726464 imageBytes=40 stop=exit |
| arith-loop | jit globals/trap (ours)                              |         |           |                |             |       |        |                          result=-1188726464 imageBytes=40 stop=exit |
| arith-loop | 8086emu 1.5.1 (unverified; no throughput comparison) |         |           |                |             |       |        |  nominalStepBudget=8000006 imageBytes=40 halted=true stoppedAtPc=40 |
| divmod     | interpreter (ours)                                   |   257.0 |     257.7 |           4.5% | median MIPS |  31.0 |  x1.00 |                                                             8000010 |
| divmod     | jit globals/trap (ours)                              |     9.2 |      10.9 |          57.2% | median MIPS | 731.5 | x23.56 |                                                             8000010 |
| divmod     | 8086emu 1.5.1 (unverified; no throughput comparison) |    73.0 |      73.7 |          15.6% | median MIPS |     - |      - |                                                                   - |
| divmod     | interpreter (ours)                                   |         |           |                |             |       |        |                           result=-960849228 imageBytes=72 stop=exit |
| divmod     | jit globals/trap (ours)                              |         |           |                |             |       |        |                           result=-960849228 imageBytes=72 stop=exit |
| divmod     | 8086emu 1.5.1 (unverified; no throughput comparison) |         |           |                |             |       |        |  nominalStepBudget=8000010 imageBytes=72 halted=true stoppedAtPc=72 |
| branchy    | interpreter (ours)                                   |   168.6 |     168.8 |           8.7% | median MIPS |  30.2 |  x1.00 |                                                             5100215 |
| branchy    | jit globals/trap (ours)                              |     9.6 |      11.8 |          52.3% | median MIPS | 430.7 | x14.25 |                                                             5100215 |
| branchy    | 8086emu 1.5.1 (unverified; no throughput comparison) |    52.6 |      52.7 |          13.2% | median MIPS |     - |      - |                                                                   - |
| branchy    | interpreter (ours)                                   |         |           |                |             |       |        |                               result=600000 imageBytes=80 stop=exit |
| branchy    | jit globals/trap (ours)                              |         |           |                |             |       |        |                               result=600000 imageBytes=80 stop=exit |
| branchy    | 8086emu 1.5.1 (unverified; no throughput comparison) |         |           |                |             |       |        | nominalStepBudget=5100215 imageBytes=80 halted=false stoppedAtPc=44 |

<details><summary>JIT compile cost</summary>

| case       | variant                 | regions | blocks | wasm bytes | compile ms | instantiate ms |
| ---------- | ----------------------- | ------: | -----: | ---------: | ---------: | -------------: |
| arith-loop | jit globals/trap (ours) |       1 |      2 |        730 |       0.14 |           0.07 |
| divmod     | jit globals/trap (ours) |       1 |      2 |        790 |       0.20 |           0.07 |
| branchy    | jit globals/trap (ours) |       1 |      5 |        920 |       0.22 |           0.10 |

</details>

## smp

| case                   | variant              | best ms | median ms | range / median | metric                     |  value | vs ref | instructions |
| ---------------------- | -------------------- | ------: | --------: | -------------: | -------------------------- | -----: | -----: | -----------: |
| worker startup x2      | interpreter          |   185.4 |     204.1 |          13.9% | ms (lower better)          |  185.4 |  x1.00 |            6 |
| worker startup x2      | jit globals/trap     |   195.4 |     200.9 |           6.7% | ms (lower better)          |  195.4 |  x1.05 |            6 |
| worker startup x2      | jit memory/inline    |   216.9 |     232.1 |           7.2% | ms (lower better)          |  216.9 |  x1.17 |            6 |
| amo-counter x2         | interpreter          |   232.4 |     240.9 |           8.8% | ms (lower better)          |  232.4 |  x1.00 |         6154 |
| amo-counter x2         | jit globals/trap     |   218.5 |     219.2 |           9.9% | ms (lower better)          |  218.5 |  x0.94 |         6154 |
| amo-counter x2         | jit memory/inline    |   205.0 |     214.6 |          22.1% | ms (lower better)          |  205.0 |  x0.88 |         6154 |
| lrsc-spinlock x2       | interpreter          |   225.6 |     236.1 |           9.1% | ms (lower better)          |  225.6 |  x1.00 |        25658 |
| lrsc-spinlock x2       | jit globals/trap     |   227.6 |     238.9 |          10.6% | ms (lower better)          |  227.6 |  x1.01 |        14573 |
| lrsc-spinlock x2       | jit memory/inline    |   234.5 |     251.9 |          19.3% | ms (lower better)          |  234.5 |  x1.04 |        14699 |
| worker startup x4      | interpreter          |   403.6 |     435.0 |          13.4% | ms (lower better)          |  403.6 |  x1.00 |           12 |
| worker startup x4      | jit globals/trap     |   408.0 |     418.7 |           6.2% | ms (lower better)          |  408.0 |  x1.01 |           12 |
| worker startup x4      | jit memory/inline    |   384.2 |     416.9 |           9.7% | ms (lower better)          |  384.2 |  x0.95 |           12 |
| amo-counter x4         | interpreter          |   443.7 |     461.3 |           5.9% | ms (lower better)          |  443.7 |  x1.00 |        12308 |
| amo-counter x4         | jit globals/trap     |   404.7 |     434.6 |          10.5% | ms (lower better)          |  404.7 |  x0.91 |        12308 |
| amo-counter x4         | jit memory/inline    |   389.9 |     424.0 |          11.3% | ms (lower better)          |  389.9 |  x0.88 |        12308 |
| lrsc-spinlock x4       | interpreter          |   477.6 |     503.7 |           8.6% | ms (lower better)          |  477.6 |  x1.00 |        70582 |
| lrsc-spinlock x4       | jit globals/trap     |   482.6 |     528.0 |          10.7% | ms (lower better)          |  482.6 |  x1.01 |        62647 |
| lrsc-spinlock x4       | jit memory/inline    |   494.1 |     501.0 |           6.2% | ms (lower better)          |  494.1 |  x1.03 |        46567 |
| worker startup x8      | interpreter          |   844.0 |     867.7 |           5.6% | ms (lower better)          |  844.0 |  x1.00 |           24 |
| worker startup x8      | jit globals/trap     |   856.2 |     886.1 |           5.6% | ms (lower better)          |  856.2 |  x1.01 |           24 |
| worker startup x8      | jit memory/inline    |   842.8 |     864.8 |           4.0% | ms (lower better)          |  842.8 |  x1.00 |           24 |
| amo-counter x8         | interpreter          |   939.8 |    1006.5 |           7.0% | ms (lower better)          |  939.8 |  x1.00 |        24616 |
| amo-counter x8         | jit globals/trap     |   973.0 |     988.5 |          12.4% | ms (lower better)          |  973.0 |  x1.04 |        24616 |
| amo-counter x8         | jit memory/inline    |   944.8 |     951.6 |          17.0% | ms (lower better)          |  944.8 |  x1.01 |        24616 |
| lrsc-spinlock x8       | interpreter          |  1257.5 |    1370.2 |          26.2% | ms (lower better)          | 1257.5 |  x1.00 |       216332 |
| lrsc-spinlock x8       | jit globals/trap     |  1150.9 |    1156.6 |          16.4% | ms (lower better)          | 1150.9 |  x0.92 |       101285 |
| lrsc-spinlock x8       | jit memory/inline    |  1139.9 |    1215.5 |           9.5% | ms (lower better)          | 1139.9 |  x0.91 |        86861 |
| litmus sb              | interpreter          |   287.1 |     297.0 |          16.9% | rounds/s                   |   6966 |  x1.00 |      1053478 |
| litmus sb              | jit globals/trap     |   221.2 |     228.2 |          10.0% | rounds/s                   |   9040 |  x1.30 |      1077308 |
| litmus sb-fence        | interpreter          |   294.2 |     308.1 |          12.6% | rounds/s                   |   6799 |  x1.00 |      1137176 |
| litmus sb-fence        | jit globals/trap     |   380.3 |     392.0 |           6.6% | rounds/s                   |   5259 |  x0.77 |     70844632 |
| litmus sb-atomic       | interpreter          |   299.5 |     302.1 |          12.4% | rounds/s                   |   6679 |  x1.00 |      1188782 |
| litmus sb-atomic       | jit globals/trap     |   359.2 |     370.9 |           5.4% | rounds/s                   |   5568 |  x0.83 |     71224862 |
| litmus mp              | interpreter          |   320.4 |     356.9 |          24.9% | rounds/s                   |   6243 |  x1.00 |      1492152 |
| litmus mp              | jit globals/trap     |   373.7 |     387.3 |          11.7% | rounds/s                   |   5352 |  x0.86 |     79845552 |
| litmus mp-fence        | interpreter          |   293.3 |     311.6 |           8.3% | rounds/s                   |   6819 |  x1.00 |      1120616 |
| litmus mp-fence        | jit globals/trap     |   355.5 |     402.3 |          28.6% | rounds/s                   |   5626 |  x0.83 |     75790398 |
| litmus lb              | interpreter          |   306.7 |     315.7 |           6.7% | rounds/s                   |   6522 |  x1.00 |      1050720 |
| litmus lb              | jit globals/trap     |   386.9 |     399.7 |          13.3% | rounds/s                   |   5169 |  x0.79 |     77606736 |
| litmus lb-fence        | interpreter          |   292.5 |     298.5 |          10.2% | rounds/s                   |   6838 |  x1.00 |      1085474 |
| litmus lb-fence        | jit globals/trap     |   364.1 |     368.9 |           4.9% | rounds/s                   |   5494 |  x0.80 |     72851362 |
| litmus corr            | interpreter          |   272.2 |     280.8 |           4.1% | rounds/s                   |   7348 |  x1.00 |       842474 |
| litmus corr            | jit globals/trap     |   351.5 |     354.3 |          10.3% | rounds/s                   |   5690 |  x0.77 |     68835874 |
| litmus iriw            | interpreter          |  2091.7 |    2136.9 |           6.3% | rounds/s                   |     48 |  x1.00 |     66736292 |
| litmus iriw            | jit globals/trap     |  2166.7 |    2308.4 |           7.7% | rounds/s                   |     46 |  x0.97 |   2228694722 |
| wfi-park (timer armed) | interpreter          |   149.6 |     150.6 |           1.0% | host CPU ms (lower better) |    3.9 |  x1.00 |           23 |
| wfi-park (timer armed) | jit globals/trap     |   149.6 |     150.5 |           0.7% | host CPU ms (lower better) |    3.8 |  x0.97 |           23 |
| wfi busy-wait baseline | interpreter          |   193.5 |     201.2 |           6.4% | host CPU ms (lower better) |  207.5 |  x1.00 |      6000005 |
| wfi busy-wait baseline | jit globals/trap     |     6.2 |       6.8 |         267.1% | host CPU ms (lower better) |    8.9 |  x0.04 |      6000005 |
| fence cost (JIT)       | no fence             |   0.276 |     0.349 |        1230.2% | ms (lower better)          |    0.3 |  x1.00 |        80005 |
| fence cost (JIT)       | fence each iteration |     7.4 |       8.1 |          88.7% | ms (lower better)          |    7.4 | x27.00 |       100005 |

## standard

| case      | variant     | best ms | median ms | range / median | metric            |  value | vs ref |                              instructions |
| --------- | ----------- | ------: | --------: | -------------: | ----------------- | -----: | -----: | ----------------------------------------: |
| coremark  | interpreted |   577.0 |     580.9 |           3.9% | CoreMark          |   69.3 |  x1.00 |                                  13351156 |
| coremark  | jit         |   556.1 |     568.7 |           4.6% | CoreMark          |   71.9 |  x1.04 |                                  13351156 |
| coremark  | interpreted |         |           |                |                   |        |        | exit=0 validated=true guestScore=3.262446 |
| coremark  | jit         |         |           |                |                   |        |        | exit=0 validated=true guestScore=3.262446 |
| dhrystone | interpreted |  4171.9 |    4225.1 |           5.2% | Dhyrstones/s      |  23970 |  x1.00 |                                  85479807 |
| dhrystone | jit         |  2668.3 |    2768.8 |           9.2% | Dhyrstones/s      |  37476 |  x1.56 |                                  85479807 |
| dhrystone | interpreted |         |           |                |                   |        |        |                         exit=0 valid=true |
| dhrystone | jit         |         |           |                |                   |        |        |                         exit=0 valid=true |
| boot      | interpreted |   0.010 |     0.015 |         144.3% | ms (lower better) | 0.0095 |  x1.00 |                                        55 |
| boot      | interpreted |         |           |                |                   |        |        |                        exit=0 banner=true |

Measured in 269.7 s.
