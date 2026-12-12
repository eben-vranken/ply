//! ply-data: builds Ply's opening data from the Lichess open databases (CC0).
//!
//!   ply-data build --month 2026-10 --out ../app/public/data
//!
//! Each stage caches its result under --cache, so an interrupted build picks up
//! where it stopped. Delete a cache file to redo that stage.

mod chess;
mod emit;
mod evals;
mod games;
mod ideas;
mod openings;
mod pooled;
mod positions;
mod source;
mod traps;

use ahash::AHashSet;
use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use flate2::read::GzDecoder;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Parser)]
#[command(name = "ply-data", version, about = "Build Ply's opening tree, trap and puzzle data")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run every stage and write the app data files.
    Build(Build),
    /// Count the distinct positions in the band trees and how many reach 50, 200 and 1,000 games.
    Positions(Positions),
    /// What each common move stops: the threat after a pass, per position (ideas-<band>.json.gz).
    Ideas(Ideas),
}

#[derive(Parser)]
struct Ideas {
    /// Directory with manifest.json and tree-<band>.json.gz (the app's public/data); the files are written here
    #[arg(long, default_value = "../app/public/data")]
    data: PathBuf,
    /// Stockfish binary
    #[arg(long, default_value = "stockfish")]
    stockfish: String,
    #[arg(long, default_value_t = 12)]
    depth: u32,
    /// Parallel single-threaded Stockfish processes
    #[arg(long, default_value_t = 10)]
    procs: usize,
    /// Searches done before, as JSON lines
    #[arg(long, default_value = "cache/ideas.jsonl")]
    cache: PathBuf,
}

#[derive(Parser)]
struct Positions {
    /// Directory with manifest.json and tree-<band>.json.gz (the app's public/data)
    #[arg(long, default_value = "../app/public/data")]
    data: PathBuf,
    /// Game counts to report
    #[arg(long, value_delimiter = ',', default_value = "50,200,1000")]
    at: Vec<u64>,
}

#[derive(Parser)]
struct Build {
    /// Lichess database month (most recent complete month), YYYY-MM
    #[arg(long)]
    month: String,
    /// Output directory (the app's public/data)
    #[arg(long, default_value = "../app/public/data")]
    out: PathBuf,
    /// Stage cache directory
    #[arg(long, default_value = "cache")]
    cache: PathBuf,
    /// Keep a copy of every download here so re-runs read from disk
    #[arg(long)]
    keep_downloads: Option<PathBuf>,
    /// Override the game source (path or URL)
    #[arg(long)]
    games: Option<String>,
    /// More months (YYYY-MM) or game files to read, in order, when the first runs out before every band
    /// is full: the rarer high-rated bands need more than one month
    #[arg(long, value_delimiter = ',')]
    extra_months: Vec<String>,
    /// Override the eval DB source (path or URL)
    #[arg(long)]
    evals: Option<String>,
    /// Override the puzzle DB source (path or URL)
    #[arg(long)]
    puzzles: Option<String>,
    /// Directory or URL prefix holding a.tsv … e.tsv
    #[arg(long, default_value = openings::TSV_BASE)]
    openings: String,
    /// Stockfish 17 binary
    #[arg(long, default_value = "cache/sf17/stockfish/stockfish-windows-x86-64-avx2.exe")]
    stockfish: String,
    #[arg(long, default_value_t = 18)]
    sf_depth: u32,
    /// Parallel single-threaded Stockfish processes
    #[arg(long, default_value_t = 10)]
    sf_procs: usize,
    #[arg(long, default_value_t = 3_000_000)]
    max_games: u64,
    /// Rating bands to build (Lichess ratings; each takes games where both players are within band−100 … band+99).
    /// Bands already counted in the cache are not counted again.
    #[arg(long, value_delimiter = ',', default_value = "1000,1200,1400,1600,1800,2000")]
    bands: Vec<u32>,
    /// Stop the game stream after this many games (testing)
    #[arg(long, default_value_t = 0)]
    limit_games: u64,
    #[arg(long, default_value_t = 50)]
    min_games: u32,
    /// Moves listed under a node need at least this many games
    #[arg(long, default_value_t = 10)]
    min_edge: u32,
    /// gzipped size budget per band, MB
    #[arg(long, default_value_t = 25)]
    budget_mb: u64,
    /// Months (YYYY-MM) or game files pooled over every rating, to carry lines past the band's own data.
    /// Read twice, so keep them on disk (--keep-downloads, or local paths). Empty: bands only.
    #[arg(long, value_delimiter = ',')]
    pooled_months: Vec<String>,
    /// A pooled (deep) position needs at least this many games (at most 255)
    #[arg(long, default_value_t = 50)]
    pooled_min: u32,
    /// A band position with fewer games than this also gets the pooled replies in the deep data.
    /// 50 / 3% ≈ 1,700: below it the app's reply rule (≥ 50 games and ≥ 3%) can't see every common
    /// reply in the band's own games.
    #[arg(long, default_value_t = 1700)]
    band_trust: u32,
    /// Deep lines follow replies with at least this share of their position's games, % (the app's reply threshold)
    #[arg(long, default_value_t = 3.0)]
    follow_pct: f64,
    /// … and at least this many games (the app's minimum for a reply)
    #[arg(long, default_value_t = 50)]
    follow_min: u32,
    /// Deep lines also follow your own moves other than the default with at least this share, % (0: the default only)
    #[arg(long, default_value_t = 5.0)]
    own_pct: f64,
    /// … in the first this many plies only (later, the deep data would multiply)
    #[arg(long, default_value_t = 10)]
    own_plies: u32,
    /// Stockfish depth for deep positions the eval DB lacks (many, and only for line continuations)
    #[arg(long, default_value_t = 12)]
    deep_sf_depth: u32,
    /// Memory for the pooled pass's sketch, MB
    #[arg(long, default_value_t = 4096)]
    sketch_mb: u64,
    /// Threads parsing games in the pooled pass (0: all but one)
    #[arg(long, default_value_t = 0)]
    threads: usize,
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Build(b) => build(b),
        Cmd::Ideas(i) => ideas::run(&i.data, &i.stockfish, i.depth, i.procs, &i.cache),
        Cmd::Positions(p) => {
            let m: emit::Manifest = serde_json::from_reader(std::fs::File::open(p.data.join("manifest.json")).context("manifest.json")?)?;
            let trees = m.bands.iter().map(|&b| Ok((b, positions::read_tree(&p.data.join(format!("tree-{b}.json.gz")))?))).collect::<Result<Vec<_>>>()?;
            println!("Data {} ({} bands)\n", m.version, m.bands.len());
            positions::print(&positions::count(&trees, &p.at));
            Ok(())
        }
    }
}

fn read_gz_json<T: serde::de::DeserializeOwned>(p: &Path) -> Result<T> {
    Ok(serde_json::from_reader(BufReader::new(GzDecoder::new(std::fs::File::open(p)?)))?)
}
fn write_gz_json<T: serde::Serialize>(p: &Path, v: &T) -> Result<()> {
    let mut e = flate2::write::GzEncoder::new(std::fs::File::create(p)?, flate2::Compression::fast());
    serde_json::to_writer(&mut e, v)?;
    e.finish()?;
    Ok(())
}

fn build(b: Build) -> Result<()> {
    let t0 = Instant::now();
    std::fs::create_dir_all(&b.cache)?;
    if let Some(k) = &b.keep_downloads {
        source::KEEP.set(k.clone()).ok();
    }
    let games_src = b.games.clone().unwrap_or_else(|| format!("https://database.lichess.org/standard/lichess_db_standard_rated_{}.pgn.zst", b.month));
    let evals_src = b.evals.clone().unwrap_or_else(|| "https://database.lichess.org/lichess_db_eval.jsonl.zst".into());
    let puzzles_src = b.puzzles.clone().unwrap_or_else(|| "https://database.lichess.org/lichess_db_puzzle.csv.zst".into());

    // 1. openings
    eprintln!("[1/6] openings");
    let ops_cache = b.cache.join("openings.json");
    let ops: Vec<openings::Opening> = if ops_cache.exists() {
        serde_json::from_slice(&std::fs::read(&ops_cache)?)?
    } else {
        let o = openings::load_all(&b.openings)?;
        std::fs::write(&ops_cache, serde_json::to_vec(&o)?)?;
        o
    };
    let op_by_epd = openings::by_epd(&ops);
    eprintln!("  {} named openings", ops.len());

    // 2–3. frequencies and pruning
    eprintln!("[2/6] game frequencies ({games_src})");
    let month_url = |m: &str| if m.contains('/') || m.contains('\\') || m.ends_with(".zst") { m.to_string() } else { format!("https://database.lichess.org/standard/lichess_db_standard_rated_{m}.pgn.zst") };
    let raw_path = |band: u32| b.cache.join(format!("raw-{band}.json.gz"));
    // only the bands not counted yet go through the game stream
    let todo: Vec<u32> = b.bands.iter().copied().filter(|&band| !raw_path(band).exists()).collect();
    if !todo.is_empty() {
        eprintln!("  counting bands {todo:?}");
        let srcs: Vec<String> = std::iter::once(games_src.clone()).chain(b.extra_months.iter().map(|m| month_url(m))).collect();
        let counts = games::count(&srcs, &games::StreamOpts { max_per_band: b.max_games, limit_games: b.limit_games }, &todo)?;
        for (i, c) in counts.iter().enumerate() {
            let band = todo[i];
            let raw = games::rebuild(c, b.min_games, b.min_edge);
            eprintln!("  band {band}: {} games, {} nodes", c.games, raw.len());
            write_gz_json(&raw_path(band), &raw)?;
        }
    }
    let mut band_raws = Vec::new();
    for &band in &b.bands {
        let r: Vec<games::RawNode> = read_gz_json(&raw_path(band))?;
        band_raws.push(r);
    }

    // pooled counts: every rating, several months, for the positions past each band's data
    let pooled_raw: Option<Vec<games::RawNode>> = if b.pooled_months.is_empty() {
        None
    } else {
        let p = b.cache.join("raw-pooled.json.gz");
        if !p.exists() {
            anyhow::ensure!(b.pooled_min <= 255, "--pooled-min is at most 255");
            let srcs: Vec<String> = b.pooled_months.iter().map(|m| month_url(m)).collect();
            if b.keep_downloads.is_none() && srcs.iter().any(|s| s.starts_with("http")) {
                eprintln!("  note: without --keep-downloads the pooled months are downloaded twice (one per pass)");
            }
            let threads = if b.threads > 0 { b.threads } else { std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).saturating_sub(1).max(1) };
            eprintln!("[2b] pooled counts over {srcs:?}");
            let c = pooled::count(&srcs, &pooled::Opts {
                min_games: b.pooled_min,
                min_edge: b.min_edge,
                sketch_bytes: b.sketch_mb << 20,
                threads,
                limit_games: b.limit_games,
                // named after what it counted, so other months or sizes don't reuse it
                sketch_cache: Some(b.cache.join(format!("pooled-sketch-{}.bin", traps::stable_id(&[&srcs.join(","), &b.sketch_mb.to_string(), &b.limit_games.to_string()])))),
            })?;
            let raw = pooled::rebuild(&c, b.pooled_min, b.min_edge);
            eprintln!("  pooled: {} games, {} nodes", c.games, raw.len());
            write_gz_json(&p, &raw)?;
        }
        Some(read_gz_json(&p)?)
    };
    // Deep data: the pooled positions each band's lines reach past the band's own data (see
    // pooled::deep_walk). The band trees themselves stay as they are.
    // band positions are judged with the evaluations the bands' own games reach, as before pooled counts
    let mut ev0 = evals::Evals::default();
    let mut deep: ahash::AHashMap<String, pooled::Deep> = ahash::AHashMap::new();
    if let Some(p) = &pooled_raw {
        evals::load_cache(&b.cache.join("evals-db.jsonl"), &mut ev0)?;
        evals::load_cache(&b.cache.join("evals-sf.jsonl"), &mut ev0)?;
        let band_ev: evals::Evals = band_raws.iter().flatten().filter_map(|n| ev0.get(&n.epd).map(|e| (n.epd.clone(), e.clone()))).collect();
        let pi: ahash::AHashMap<&str, &games::RawNode> = p.iter().map(|n| (n.epd.as_str(), n)).collect();
        let f = pooled::Follow { trust: b.band_trust, min_pool: b.pooled_min, follow_pct: b.follow_pct / 100.0, follow_min: b.follow_min, root_pct: 0.01, own_pct: b.own_pct / 100.0, own_plies: b.own_plies };
        for (i, r) in band_raws.iter().enumerate() {
            let before = deep.len();
            for white in [true, false] {
                pooled::deep_walk(r, &pi, &f, white, &band_ev, &ev0, &op_by_epd, &mut deep);
            }
            eprintln!("  band {}: {} new deep positions ({} in all)", b.bands[i], deep.len() - before, deep.len());
        }
    }
    drop(ev0);
    let raws = &band_raws;

    // 4. evaluations
    eprintln!("[3/6] evaluations");
    let mut need = AHashSet::new();
    for r in raws.iter() {
        for n in r {
            need.insert(n.epd.clone());
        }
    }
    need.extend(deep.keys().cloned());
    let db_cache = b.cache.join("evals-db.jsonl");
    let db_done = b.cache.join("evals-db.done");
    let sf_cache = b.cache.join("evals-sf.jsonl");
    // positions looked up in the eval DB and not found there (they go to Stockfish)
    let miss_path = b.cache.join("evals-db-miss.txt");
    let mut ev = evals::Evals::default();
    evals::load_cache(&db_cache, &mut ev)?;
    let lookup: AHashSet<String> = if !db_done.exists() {
        // restart the join from scratch (the cache may hold a partial pass)
        ev.clear();
        let _ = std::fs::remove_file(&db_cache);
        let _ = std::fs::remove_file(&miss_path);
        need.clone()
    } else {
        // new positions (new bands, pooled counts): only those with no eval and not searched for before
        evals::load_cache(&sf_cache, &mut ev)?;
        let missed: AHashSet<String> = std::fs::read_to_string(&miss_path).unwrap_or_default().lines().map(String::from).collect();
        need.iter().filter(|e| !ev.contains_key(*e) && !missed.contains(*e)).cloned().collect()
    };
    if !lookup.is_empty() {
        eprintln!("  {} positions to look up in the eval DB", lookup.len());
        evals::join_db(&evals_src, &lookup, &db_cache, &mut ev)?;
        let missed: Vec<&str> = lookup.iter().filter(|e| !ev.contains_key(*e)).map(|e| e.as_str()).collect();
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&miss_path)?;
        use std::io::Write;
        for e in missed {
            writeln!(f, "{e}")?;
        }
    }
    let joined: Vec<u32> = std::fs::read_to_string(&db_done).unwrap_or_default().split(',').filter_map(|x| x.trim().parse().ok()).collect();
    let all: Vec<String> = joined.iter().chain(b.bands.iter()).copied().collect::<std::collections::BTreeSet<u32>>().iter().map(|x| x.to_string()).collect();
    std::fs::write(&db_done, all.join(","))?;
    evals::load_cache(&sf_cache, &mut ev)?;
    let band_epds: AHashSet<&str> = raws.iter().flatten().map(|n| n.epd.as_str()).collect();
    let (mut missing, mut deep_missing): (Vec<String>, Vec<String>) = need.iter().filter(|e| !ev.contains_key(*e)).cloned().partition(|e| band_epds.contains(e.as_str()));
    // most-reached positions first, so a stopped run has the important ones
    let weight: ahash::AHashMap<&str, u32> = raws.iter().flatten().chain(deep.values().map(|d| &d.node)).fold(ahash::AHashMap::new(), |mut m, n| {
        *m.entry(n.epd.as_str()).or_insert(0) += n.g;
        m
    });
    missing.sort_by_key(|e| weight.get(e.as_str()).copied().unwrap_or(0));
    deep_missing.sort_by_key(|e| weight.get(e.as_str()).copied().unwrap_or(0));
    eprintln!("  {} of {} band positions need Stockfish (depth {})", missing.len(), band_epds.len(), b.sf_depth);
    evals::stockfish_all(&b.stockfish, missing, b.sf_depth, b.sf_procs, &sf_cache, &mut ev)?;
    if !deep.is_empty() {
        eprintln!("  {} of {} deep positions need Stockfish (depth {})", deep_missing.len(), deep.len(), b.deep_sf_depth);
        evals::stockfish_all(&b.stockfish, deep_missing, b.deep_sf_depth, b.sf_procs, &sf_cache, &mut ev)?;
    }

    // 5–8. defaults, traps; emit trees
    eprintln!("[4/6] default moves and traps");
    let version = format!("{}-{}", b.month, emit::git_short_hash());
    let mut files = Vec::new();
    files.push(emit::write(&b.out, "openings.json", &serde_json::to_vec(&ops)?)?);
    // band trees and traps see only the evaluations of positions the bands' own games reach, as before
    // pooled counts: a default move or a trap's mistake must lead to a position some band reaches in
    // --min-games games (the eval cache now also holds the pooled positions)
    let own_evals: evals::Evals = raws.iter().flatten().filter_map(|n| ev.get(&n.epd).map(|e| (n.epd.clone(), e.clone()))).collect();
    for (i, raw) in raws.iter().enumerate() {
        let band = b.bands[i];
        let mut min = b.min_games;
        let mut cut = raw.clone();
        loop {
            let a = traps::analyse(&cut, &own_evals, &op_by_epd);
            let tree = emit::gz_json(&a.tree)?;
            if (tree.len() as u64) > b.budget_mb << 20 && min < 1000 {
                min = if min < 100 { 100 } else { min * 2 };
                eprintln!("  band {band}: {} MB over budget; rebuilding at ≥{min} games", tree.len() >> 20);
                cut = games::recut(raw, min);
                continue;
            }
            let punish = a.traps.iter().filter(|t| t.kind == "punish").count();
            eprintln!("  band {band}: {} nodes, {:.1} MB gz, {punish} punish, {} danger", a.tree.len(), tree.len() as f64 / 1048576.0, a.traps.len() - punish);
            files.push(emit::write(&b.out, &format!("tree-{band}.json.gz"), &tree)?);
            files.push(emit::write(&b.out, &format!("traps-{band}.json.gz"), &emit::gz_json(&a.traps)?)?);
            break;
        }
    }

    // deep files, one per opening family (docs/DATA_CONTRACT.md): the app loads those its lines reach
    let mut deep_files = std::collections::BTreeMap::new();
    if !deep.is_empty() {
        eprintln!("[4b] deep files");
        let mut by_family: std::collections::BTreeMap<String, std::collections::BTreeMap<String, traps::TreeNode>> = Default::default();
        let mut skipped = 0;
        for (e, d) in &deep {
            let (Some(x), Some(pos)) = (ev.get(e), chess::parse(e)) else {
                skipped += 1;
                continue;
            };
            let dm = d.d.clone().or_else(|| pooled::default_of(&pos, &d.node, &ev)).unwrap_or_default();
            let family = d.o.and_then(|o| ops.get(o as usize)).map(|o| o.family.clone()).unwrap_or_else(|| "Other".into());
            by_family.entry(family).or_default().insert(e.clone(), traps::TreeNode { g: d.node.g, e: x.cp, o: d.o, d: dm, m: d.node.m.clone(), p: Some(1) });
        }
        let (mut total, mut n) = (0u64, 0usize);
        for (family, nodes) in &by_family {
            let name = format!("deep-{}.json.gz", traps::stable_id(&[family]));
            let f = emit::write(&b.out, &name, &emit::gz_json(nodes)?)?;
            total += f.bytes;
            n += nodes.len();
            deep_files.insert(family.clone(), name);
            files.push(f);
        }
        eprintln!("  {n} deep positions in {} files, {:.1} MB gz ({skipped} without an eval left out)", by_family.len(), total as f64 / 1048576.0);
    }

    // 9. puzzles
    eprintln!("[5/6] puzzles");
    let pz_cache = b.cache.join("puzzles.json");
    let pz: Vec<traps::Puzzle> = if pz_cache.exists() {
        serde_json::from_slice(&std::fs::read(&pz_cache)?)?
    } else {
        let input = source::zstd_text(&puzzles_src, source::Progress::default()).context("puzzle DB")?;
        let p = traps::puzzles(BufReader::new(input), &ops);
        std::fs::write(&pz_cache, serde_json::to_vec(&p)?)?;
        p
    };
    eprintln!("  {} puzzles kept", pz.len());
    files.push(emit::write(&b.out, "puzzles.json.gz", &emit::gz_json(&pz)?)?);

    // 10. manifest
    eprintln!("[6/6] manifest");
    let m = emit::Manifest { version: version.clone(), month: b.month.clone(), built: chrono_now(), bands: b.bands.clone(), files, deep: deep_files };
    std::fs::write(b.out.join("manifest.json"), serde_json::to_vec_pretty(&m)?)?;
    eprintln!("done: data version {version} in {:.1} min", t0.elapsed().as_secs_f64() / 60.0);
    Ok(())
}

fn chrono_now() -> String {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    // days → civil date (Howard Hinnant's algorithm)
    let z = (s / 86400) as i64 + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if mo <= 2 { 1 } else { 0 };
    format!("{y:04}-{mo:02}-{d:02}")
}
