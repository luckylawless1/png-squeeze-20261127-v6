# png-squeeze-01 entry v6

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/luckylawless1/png-squeeze-20261127-v6/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/luckylawless1/png-squeeze-20261127-v6/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG compressor for 1280x720 screenshots, in a single `main.ts`
(Node 22, no dependencies, no network).

How it squeezes:

1. Decodes the stored RGBA PNG to exact pixels.
2. Picks the smallest exact form: palette (by count, by luminance, or by a
   greedy nearest-neighbour walk through RGB space, with tRNS) when the image
   holds at most 256 colours, grey / grey+alpha when every pixel is grey,
   RGB / RGBA otherwise, and a tRNS key when a single transparent value
   allows dropping the alpha channel. The three best screened candidates are
   kept, weighed by zlib level 6 plus the PLTE/tRNS chunk bytes, because the
   screen level can mis-rank a close call.
3. Chooses each row's filter: fixed, minimum-sum, fewest-distinct-pairs, or
   per-row brute force weighed by a zlib run over the row.
4. Writes the winner with the smaller of zlib level 9 (default and filtered
   strategies, memLevel 8 and 9, and the RLE strategy on the winner) and a
   bounded optimal-parse DEFLATE of its own: hash-chain LZ77 with lazy
   matching, distance tie-breaking, a run and same-column-one-row-up
   candidate, iterative Huffman cost refinement (stopping early when the
   cost tables converge), then one more parse under the converged tables —
   a deep-chain greedy parse on large streams, a shortest-path
   (dynamic-programming) parse on small ones — and the winning parse
   emitted as one dynamic or fixed Huffman block or as several blocks
   split at row boundaries, each block with its own Huffman tables —
   dynamic or fixed per block, so the tables follow the image's changing
   content — whichever emits fewer bytes. Split layouts are ranked by an
   exact bit estimate and only the best one is emitted; the deep parse's
   layouts are the refined parse's five best. The optimal-parse stream is
   verified by inflating it back to the screened data before it is
   shipped; on any failure the zlib stream stands.

Deterministic: fixed search effort, no clock, no randomness, so two runs
write the same bytes (verified: two full runs byte-identical). One run over
the whole set, inside the 60 s wall: the practice set takes the same CPU
as v5 (about 59 s of CPU on the build machine for both).

## Practice score (kit scorer, identical practice inputs)

- v5 (standing entry): **714,255** / 1,000,000, total output 551,751 B.
- v6 (this build): **727,615** / 1,000,000, total output 545,766 B
  (**+13,360**, wins on i001/i004/i005/i008, ties i002/i003/i006/i007,
  never loses).

Per-instance output bytes, v6 vs v5: i001 11,676 / 12,291; i002 50,404 /
50,404; i003 104,483 / 104,483; i004 100,279 / 105,072; i005 15,535 /
16,318; i006 178,032 / 178,032; i007 60,890 / 60,890; i008 23,467 /
24,261.

## What v6 does differently from v5

- Small streams (palette / grey, at most 1.5 MB of filtered data) end with
  a shortest-path DP parse instead of the deep-chain greedy parse. The
  greedy parse prices each match locally and lazily; the DP prices every
  position exactly against the best refinement parse's cost tables: a
  first pass records the longest match at every position (run, the byte
  one row up, then a 512-deep hash chain with a tight probe cap once a
  long cheap match is in hand), a backward pass picks the cheapest of a
  literal or a match at the recorded distance (lengths sampled at the
  length-code band starts, where a match's cost is constant within a
  band), and the winner is emitted as the cheaper by exact estimate of a
  single dynamic block or the refined parse's best split layout. This is
  the whole gain: i001 −615, i004 −4,793, i005 −783, i008 −794 bytes.
- The refinement loop runs 3 passes instead of 5 on small streams: the
  DP parse polishes the tokenisation under the tables anyway, and the
  saved passes pay for the DP. Measured total CPU is unchanged from v5.
- Large streams keep v5's pipeline byte for byte (deep-chain parse at
  1,536 under the converged tables): a DP parse was measured there and
  lost — with one recorded distance per position its length sampling is
  too coarse for rich-colour data, and it cost several times the CPU.
- Measured and rejected while building v6: a second DP round (the parse
  is a fixed point under its own tables — it reproduces itself), deeper
  DP chains (4,096 bought ~500 bytes on one instance for ~5x the DP
  cost), diagonal (rowLen±1) match candidates (longer matches at huge
  distances displaced better local parses, +53 bytes across the set),
  and an adjacency-ordered palette (no win, and its screened candidates
  could evict the eventual winner from the screen's top three).
