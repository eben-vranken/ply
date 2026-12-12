# Deeper lines: where we left off (12 Dec 2026)

Hand-off note between machines. Open this repo in Claude Code on the desktop and paste the prompt at the bottom.

## The problem

Lines stop after about 5 of your own moves past an opening's named position. Example: Black against the Accelerated London (1.d4 d5 2.Bf4). The **Line depth** setting (up to 20) doesn't help, because the data runs out first.

The reason is in `pipeline/`. Each rating band counts about 3M games from one month. The tree keeps a position only if ≥ 50 games reach it in that band, and the app teaches a reply only if it has ≥ 3% and ≥ 50 games (`docs/DATA_CONTRACT.md`, `app/src/lib/srs/lines.ts`). Measured on the current data with `cd app && npm run line-depth -- "d4 d5 Bf4" b`:

```
1000: 95345 games at the start · 183 lines · median 5 · longest 8 · ends {"nodeMissing":79,"noReplies":104}
1200: 99535 games at the start · 164 lines · median 5 · longest 8 · ends {"noReplies":111,"nodeMissing":53}
1400: 91882 games at the start · 126 lines · median 5 · longest 8 · ends {"nodeMissing":63,"noReplies":63}
1600: 79656 games at the start · 55 lines · median 5 · longest 6 · ends {"nodeMissing":33,"noReplies":22}
1800: 65740 games at the start · 56 lines · median 5 · longest 7 · ends {"nodeMissing":36,"noReplies":20}
2000: 47809 games at the start · 77 lines · median 5 · longest 9 · ends {"noReplies":31,"nodeMissing":46}
2200: 32863 games at the start · 106 lines · median 7 · longest 11 · ends {"nodeMissing":57,"noReplies":49}
2400: 12090 games at the start · 55 lines · median 7 · longest 11 · ends {"noReplies":15,"nodeMissing":40}
```

The Italian as White (`"e4 e5 Nf3 Nc6 Bc4" w`) is the same: median 5, longest 8–11. Pooling the bands from the existing `tree-*.json.gz` files barely helps (Accelerated London: longest 9). Every band was already cut at 50 games, so the deep positions are in none of them. The fix has to go in the pipeline's counting.

## The decision

Of four options (import a PGN, rebuild the data deeper, the live Lichess explorer, extend with Stockfish), the user chose **rebuilding the data deeper**:

- Count each position per band, as now, and also pooled across all ratings and 2–3 months.
- While a position has ≥ 50 games in its band, keep using the band's counts. Past that, fall back to the pooled counts. The early moves stay true to the user's rating, and the lines go several moves deeper.
- Keep the file format (`docs/DATA_CONTRACT.md`) if possible, so the app needs no change. Watch the 25 MB-per-band size budget.
- Add tests for the fallback. Measure again with `npm run line-depth` before and after.

Nothing is coded yet. Next step: pick the machine for the build.

## Which machine runs the build

A full build streams one month of games (~31 GB per month, `lichess_db_standard_rated_<month>.pgn.zst`), 2–3 months for the pooled counts, plus the eval database (~22.5 GB, `lichess_db_eval.jsonl.zst`). After that comes a Stockfish pass over positions the eval database lacks: 10 single-threaded processes at depth 18, and now many more positions than before. Each stage is cached in `pipeline/cache/` and resumes. Peak memory was ~5 GB per the README; with pooled counts expect ~6–7 GB.

Laptop (Arch Linux) and desktop (Windows 11), both measured 12 Dec 2026:

| | Laptop | Desktop |
|---|---|---|
| CPU | Intel i5-12500H, 16 threads | AMD Ryzen 5 5600X, 6 cores / 12 threads; Stockfish 17 bench ~0.95 M nodes/s on one thread |
| RAM | 15 GB total, ~10 GB available | 32 GB total, ~20 GB available |
| Free disk | 87 GB | **17 GB** on C: (the only drive), of which `pipeline/cache/downloads` already holds 47 GB |
| Download from database.lichess.org | ~3.6 MB/s (72 MB in 20 s) | ~3.9 MB/s (78 MB in 20 s) |
| Rust / Stockfish | cargo 1.98.1 / `~/.local/bin/stockfish` | cargo 1.97.1 / Stockfish 17 at `pipeline/cache/sf17/stockfish/stockfish-windows-x86-64-avx2.exe` (not on PATH; the pipeline's default path) |
| `pipeline/cache/` | almost empty (only `ideas.jsonl`): a full rebuild | the Nov 2026 build, reusable: see below |
| Estimate | ~2.5 h per month of games, ~1.7 h eval DB, 1–3 h Stockfish: **9–12 h**, overnight | ~5 min for 2026-10 from disk, ~2.2 h per further month streamed, ~5 min eval DB from disk, ~0.3–1.5 h Stockfish: **~3 h** with one extra month, **~5–6 h** with two |

What the desktop's `pipeline/cache/` holds from the Nov 2026 build (data version `2026-10-c4c049b`):

- `downloads/lichess_db_eval.jsonl.zst`: the whole eval database (22.5 GB). Scanning it from disk took 188 s in the last build, against ~1.7 h to download it on the laptop.
- `downloads/lichess_db_standard_rated_2026-10.pgn.zst.part`: 26.8 of the month's 31.0 GB (86%, ~75M games). The pipeline reads it at ~86 MB/s, about 5 min, then says "input ended early" and uses what it read. Enough for one month of pooled counts without downloading anything.
- `full/raw-<band>.json.gz` for all eight bands (1000–2400), already cut at 50 games: the band part of the fallback is reusable as is, and the README's cache rule skips bands already counted.
- `full/evals-db.jsonl` and `evals-sf.jsonl`: 144,682 positions already evaluated, which only the new, deeper positions add to.
- `full-backup-6bands/`, `samples/`, `test/`: older or test runs, ~430 MB together.

Months 2026-09 (29.2 GB) and 2026-11 (30.9 GB) are not on disk and would be streamed at ~3.9 MB/s. There's no room to keep them (`--keep-downloads`) unless ~15 GB more is freed on C:, so stream them without keeping a copy. The pipeline resumes after a dropped stream, as it did 4 times in the last build. The Stockfish figure is a guess: the eval DB lacked only 17–72 positions in the earlier builds, and positions with ≥ 50 games across all ratings are mostly popular enough to be in it, so far fewer than "many more" should need Stockfish.

**Recommendation: the desktop.** It has the 2026-10 games and the eval database on disk, and the per-band counts and evaluations from the last build, so only the pooled pass over new months is network-bound. That's about 3 h (one extra month) or 5–6 h (two) against 9–12 h on the laptop, with twice the RAM headroom for the ~6–7 GB peak. Its one constraint is disk. 17 GB free is enough if the extra months are streamed and not kept, and the outputs and cache grow by tens of MB. Free some space first anyway, so a full disk can't stop the run.

## Outcome (12 Dec 2026, desktop)

Built on the desktop: 3 months (Sep–Nov 2026) downloaded in parallel (~10 MB/s in total), then a pooled pass over all 177M non-bullet games in ~40 min (exact counts in two passes, `pipeline/src/pooled.rs`), 3.7M positions with ≥ 50 games.

What didn't work: merging the pooled counts into each band's tree. Every band file covers every opening, so the depth had to fit everywhere at once: 3.5M positions per band, cut to 25 MB it gained about one move and needed ~240 MB of memory on a phone; cut to 10 MB, about one move too, while 13% of today's default moves changed and a fifth of today's positions dropped out.

What shipped: deep files, one per opening family (`docs/DATA_CONTRACT.md`). The band trees and traps are byte for byte what they were, so nothing about your cards changes; the app fetches a family's deep file when your lines stop early there and only adds to the band's data. 179k deep positions, 66 files, 7.9 MB in all (largest 1.1 MB). `npm run line-depth` (deep files loaded as the app would; `--band-only` for the bands alone):

| From | Before (median · longest) | After |
|---|---|---|
| 1.d4 d5 2.Bf4, Black | 5 · 6–11 | 8–10 · 12–15 |
| 1.e4 e5 2.Nf3 Nc6 3.Bc4, White | 5 · 7–11 | 8–9 · 13–20 |

Follow-up the same day: from 1400 up the default after 1.d4 d5 is 2.c4, so a White Accelerated London (2.Bf4, your own choice) got no deep data. Deep lines now also follow your alternatives with ≥ 10% in the first 3 moves: White from 1.d4 d5 2.Bf4 went from median 5 · longest 8 to 9 · 15. Following alternatives everywhere was tried and is too big (2.4M positions, 84 MB; at every band position 77 MB; first 5 moves at 5%, 62 MB); this rule gives 703k positions, 30 MB in all, largest file 3.8 MB (Queen's Pawn Game).

Limits: past the first 3 moves, deep data follows the default move on your turn, so a later choice of your own gets no deep data past it. Opening names stop where Lichess's list does; deep positions carry the nearest name.

## Prompt for the desktop

> Read docs/DEEPER_LINES.md. Measure this machine the way the laptop was measured: CPU and threads, RAM total and available, free disk on the drive holding the repo, download speed from database.lichess.org (fetch ~20 s of `https://database.lichess.org/standard/lichess_db_standard_rated_2026-11.pgn.zst` with a byte range and don't keep it), Rust and Stockfish versions and paths, and what is in `pipeline/cache/` (sizes; whether raw counts and evals from the Nov 2026 build are there and reusable). Estimate the build time here as the note does for the laptop, and fill in a desktop column in the table above. Then tell me which machine should run the deeper-lines build, and why. Don't start the build or change the pipeline yet; commit and push only the updated note.
