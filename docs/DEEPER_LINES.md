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

Laptop (Arch Linux), measured 12 Dec 2026:

| | Laptop |
|---|---|
| CPU | Intel i5-12500H, 16 threads |
| RAM | 15 GB total, ~10 GB available |
| Free disk | 87 GB |
| Download from database.lichess.org | ~3.6 MB/s (72 MB in 20 s) |
| Rust / Stockfish | cargo 1.98.1 / `~/.local/bin/stockfish` |
| `pipeline/cache/` | almost empty (only `ideas.jsonl`): a full rebuild |
| Estimate | ~2.5 h per month of games, ~1.7 h eval DB, 1–3 h Stockfish: **9–12 h**, overnight |

The last build (Nov 2026) seems to have been made on the desktop: the README expects Stockfish at `cache/sf17/stockfish/stockfish-windows-x86-64-avx2.exe`. If the desktop still has its `pipeline/cache/` (`raw-<band>.json.gz`, `evals-db.jsonl`, `evals-sf.jsonl`), the existing per-band counts and evaluations are reusable. Only the pooled counts and the new positions' evaluations would be new, which makes the desktop much faster. Check that first.

## Prompt for the desktop

> Read docs/DEEPER_LINES.md. Measure this machine the way the laptop was measured: CPU and threads, RAM total and available, free disk on the drive holding the repo, download speed from database.lichess.org (fetch ~20 s of `https://database.lichess.org/standard/lichess_db_standard_rated_2026-11.pgn.zst` with a byte range and don't keep it), Rust and Stockfish versions and paths, and what is in `pipeline/cache/` (sizes; whether raw counts and evals from the Nov 2026 build are there and reusable). Estimate the build time here as the note does for the laptop, and fill in a desktop column in the table above. Then tell me which machine should run the deeper-lines build, and why. Don't start the build or change the pipeline yet; commit and push only the updated note.
