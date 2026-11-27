# PNG squeeze — smallest lossless screenshot PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/nyaa-desu/makefun-png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/nyaa-desu/makefun-png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for the make.fun **png-squeeze-01-run-20261127**
bounty. `main.ts` (Node 22, no dependencies) reads each 1280×720 RGBA screenshot
from `/input/<id>/image.png` and writes the same image, pixel-exact, as the
smallest PNG it can find in `/output/<id>/image.png`.

## How it squeezes

1. **Colour-form reduction** — where it is exact: a palette (at most 256 colours)
   in one of five orderings (by count, by luminance, by first occurrence, greedy
   nearest-neighbour, greedy horizontal-adjacency), grey or grey+alpha when every
   pixel is grey, RGB/RGBA otherwise, and a `tRNS` key when every non-opaque pixel
   is one fully transparent value.
2. **Per-row filter search** — fixed filters, the fewest-distinct-pairs heuristic,
   or brute force (each row's five filters weighed by a small deflate run against
   the 32 KiB written before it). Every candidate is screened by a full zlib
   level-6 pass.
3. **Final encode at zlib level 9** — the best three screened candidates are
   re-encoded with `Z_SYNC_FLUSH` block splits (every 128 rows), then the winner
   is tried at every 32/64/256 rows with the default and filtered strategies, and
   the smallest stream wins.

Deterministic: fixed work per image, no clock, no network, no environment input.
A full set of 8 runs in ~25–31 s on one CPU, inside the 60 s wall.

## Local results (practice set, kit checker)

| instance | theme | bytes | scale | points |
| --- | --- | --- | --- | --- |
| i001 | flat | 12,299 | 13,547 | 728 |
| i002 | rich | 51,362 | 55,063 | 712 |
| i003 | alpha | 105,260 | 107,892 | 683 |
| i004 | grey | 105,434 | 110,521 | 697 |
| i005 | flat | 16,362 | 18,669 | 749 |
| i006 | rich | 177,163 | 185,295 | 696 |
| i007 | alpha | 60,482 | 64,285 | 706 |
| i008 | grey | 24,593 | 26,807 | 722 |

Mean 711.6 points per instance — **score 711,574** on the practice set
(the house baseline, fixed Paeth RGBA at level 9, scores about 420,000).
A second set drawn from a fresh seed scored 712,751, all 8 instances exact,
so the result is not tuned to one set. Two runs on the same set write
byte-identical outputs, including as the unprivileged user.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
