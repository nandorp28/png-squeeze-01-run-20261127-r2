[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/nandorp28/png-squeeze-01-run-20261127-r2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/nandorp28/png-squeeze-01-run-20261127-r2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — round 2

A lossless PNG re-encoder. For each screenshot it decodes the stored RGBA
PNG, reduces the colour type losslessly (palette + tRNS, grey, grey+alpha,
RGB or RGBA — exact down to the RGB of fully transparent pixels), builds
nine filtered streams (the five fixed PNG filters plus per-row MSD,
entropy, distinct-symbol and residual-smoothness picks), trials every
45-row band of every stream by real deflate size, assembles per-band best
mixture streams, and deflates the finalists with a runtime-compiled C
optimal deflater: the vendored
libdeflate (in `vendor/libdeflate/`, MIT — see its `COPYING`) at level 12,
compiled with `cc -O3` into a temp directory at run time. If compilation
or the C deflater is unavailable, the same pipeline runs on `node:zlib`
level 9 instead, so the entry always answers.

Everything is decided by byte counts from the deflaters themselves — no
clock, no randomness — so two runs produce byte-identical output.

Run it the way the grader does:

```
mkdir -p out && MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=out node main.ts
```
