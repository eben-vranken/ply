//! Pooled counts: every rating, several months, for the deep positions a band's own games
//! no longer cover.
//!
//! A band's lossy counts are fine at 3M games, but pooled over ~150M games their error
//! (games / 300,000 ≈ 500) would swamp a 50-game threshold. So the pooled count is exact,
//! in two passes over the same (local) files:
//!
//! 1. A count-min sketch of every position: an upper bound on how many games reach it,
//!    in a few GB of saturating 8-bit counters.
//! 2. Exact counts only for positions the sketch puts at or above the threshold, and for
//!    the moves played from them.
//!
//! The sketch never under-counts, so every position with enough games survives pass 1;
//! the few false candidates are counted exactly in pass 2 and dropped by the rebuild.
//!
//! Parsing is the slow part (every game's first 40 plies), so a reader thread cuts the
//! decompressed text into chunks of whole games and worker threads parse them.

use crate::chess::{edge_key, epd, parse, parse_uci};
use crate::games::{self, Counts, EdgeC, Filter, Game, RawNode};
use crate::source::{self, Progress};
use ahash::{AHashMap, AHashSet};
use anyhow::Result;
use pgn_reader::Reader;
use crate::evals::Evals;
use crate::traps;
use shakmaty::{Chess, Color, Position};
use std::collections::VecDeque;
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Instant;

const ROWS: usize = 4;
const SEEDS: [u64; ROWS] = [0x9e37_79b9_7f4a_7c15, 0xbf58_476d_1ce4_e5b9, 0x94d0_49bb_1331_11eb, 0xd6e8_feb8_6659_fd93];

/// Count-min sketch with saturating 8-bit counters. `estimate` is never below the true
/// count (capped at 255), so a threshold ≤ 255 loses nothing.
pub struct Sketch {
    cells: Box<[AtomicU8]>,
    mask: u64,
}

fn mix(mut z: u64) -> u64 {
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

impl Sketch {
    /// `bytes` in total, rounded down to ROWS × a power of two.
    pub fn new(bytes: u64) -> Sketch {
        let per = (bytes / ROWS as u64).max(64);
        let width = 1u64 << (63 - per.leading_zeros()); // largest power of two ≤ per
        let cells = (0..width * ROWS as u64).map(|_| AtomicU8::new(0)).collect::<Vec<_>>().into_boxed_slice();
        Sketch { cells, mask: width - 1 }
    }
    fn idx(&self, k: u64, r: usize) -> usize {
        (r as u64 * (self.mask + 1) + (mix(k ^ SEEDS[r]) & self.mask)) as usize
    }
    pub fn add(&self, k: u64) {
        for r in 0..ROWS {
            let _ = self.cells[self.idx(k, r)].fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| v.checked_add(1));
        }
    }
    pub fn estimate(&self, k: u64) -> u8 {
        (0..ROWS).map(|r| self.cells[self.idx(k, r)].load(Ordering::Relaxed)).min().unwrap_or(0)
    }
    pub fn bytes(&self) -> usize {
        self.cells.len()
    }
    pub fn save(&self, p: &std::path::Path) -> Result<()> {
        use std::io::Write;
        let mut f = std::io::BufWriter::with_capacity(8 << 20, std::fs::File::create(p)?);
        for c in self.cells.chunks(64 << 20) {
            f.write_all(&c.iter().map(|a| a.load(Ordering::Relaxed)).collect::<Vec<u8>>())?;
        }
        f.flush()?;
        Ok(())
    }
    /// A sketch saved by `save` with the same size, or None.
    pub fn load(p: &std::path::Path, bytes: u64) -> Option<Sketch> {
        let fresh = Sketch::new(bytes);
        let mut f = std::io::BufReader::with_capacity(8 << 20, std::fs::File::open(p).ok()?);
        if std::fs::metadata(p).ok()?.len() != fresh.cells.len() as u64 {
            return None;
        }
        let mut buf = vec![0u8; 64 << 20];
        for c in fresh.cells.chunks(64 << 20) {
            f.read_exact(&mut buf[..c.len()]).ok()?;
            for (a, v) in c.iter().zip(&buf) {
                a.store(*v, Ordering::Relaxed);
            }
        }
        Some(fresh)
    }
}

pub struct Opts {
    pub min_games: u32,
    /// Moves need this many games to be listed: moves into positions with fewer aren't counted
    pub min_edge: u32,
    /// Keep the pass-1 sketch here, so a stopped build skips pass 1
    pub sketch_cache: Option<std::path::PathBuf>,
    pub sketch_bytes: u64,
    pub threads: usize,
    pub limit_games: u64,
}

/// Run `each` on every kept game (all ratings, no bullet) of `srcs`, in parallel.
/// Returns what each worker's `done` made of its state, and the number of games kept.
fn for_each_game<S: Send + 'static, O: Send + 'static>(
    srcs: &[String],
    threads: usize,
    limit_games: u64,
    label: &str,
    init: impl Fn() -> S + Send + Sync + 'static,
    each: impl Fn(&mut S, &Game) + Send + Sync + 'static,
    done: impl Fn(S) -> O + Send + Sync + 'static,
) -> Result<(Vec<O>, u64)> {
    let progress = Progress::default();
    let mut input = source::zstd_chain(srcs.to_vec(), progress.clone())?;
    let (tx, rx) = crossbeam_channel::bounded::<Vec<u8>>(threads * 4);
    let kept = Arc::new(AtomicU64::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let (init, each, done) = (Arc::new(init), Arc::new(each), Arc::new(done));
    let workers: Vec<_> = (0..threads)
        .map(|_| {
            let (rx, kept, stop, init, each, done) = (rx.clone(), kept.clone(), stop.clone(), init.clone(), each.clone(), done.clone());
            std::thread::spawn(move || {
                let mut st = init();
                let mut f = Filter::any_rating();
                for chunk in rx {
                    if stop.load(Ordering::Relaxed) {
                        continue;
                    }
                    let mut r = Reader::new(std::io::Cursor::new(chunk));
                    loop {
                        match r.read_game(&mut f) {
                            Ok(Some(Some(g))) if !g.path.is_empty() => {
                                each(&mut st, &g);
                                let n = kept.fetch_add(1, Ordering::Relaxed) + 1;
                                if limit_games > 0 && n >= limit_games {
                                    stop.store(true, Ordering::Relaxed);
                                    break;
                                }
                            }
                            Ok(Some(_)) => {}
                            Ok(None) => break,
                            Err(_) => break,
                        }
                    }
                }
                done(st)
            })
        })
        .collect();
    drop(rx);

    // reader: cut the text at game starts so each chunk holds whole games
    let t0 = Instant::now();
    let mut last = Instant::now();
    let mut carry: Vec<u8> = Vec::new();
    let mut buf = vec![0u8; 8 << 20];
    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        let n = match input.read(&mut buf) {
            Ok(n) => n,
            Err(e) => {
                eprintln!("  game stream ended: {e}");
                0
            }
        };
        if n == 0 {
            if !carry.is_empty() {
                let _ = tx.send(std::mem::take(&mut carry));
            }
            break;
        }
        carry.extend_from_slice(&buf[..n]);
        if carry.len() >= 4 << 20 {
            if let Some(cut) = find_last(&carry, b"\n[Event ") {
                let rest = carry.split_off(cut + 1);
                let _ = tx.send(std::mem::replace(&mut carry, rest));
            }
        }
        if last.elapsed().as_secs() >= 30 {
            last = Instant::now();
            let mb = progress.load(Ordering::Relaxed) >> 20;
            let s = t0.elapsed().as_secs_f64();
            eprintln!("  {label}: {}k games kept, {mb} MB in, {:.1} MB/s", kept.load(Ordering::Relaxed) / 1000, mb as f64 / s);
        }
    }
    drop(tx);
    let outs = workers.into_iter().map(|w| w.join().expect("worker panicked")).collect();
    let n = kept.load(Ordering::Relaxed);
    eprintln!("  {label}: {n} games in {:.0} s", t0.elapsed().as_secs_f64());
    Ok((outs, n))
}

fn find_last(h: &[u8], needle: &[u8]) -> Option<usize> {
    h.windows(needle.len()).rposition(|w| w == needle)
}

/// Exact pooled counts for every position reached by at least `opts.min_games` games.
pub fn count(srcs: &[String], opts: &Opts) -> Result<Counts> {
    let cached = opts.sketch_cache.as_ref().and_then(|p| Sketch::load(p, opts.sketch_bytes));
    let sketch = Arc::new(match cached {
        Some(s) => {
            eprintln!("  pass 1 of 2: sketch read from {}", opts.sketch_cache.as_ref().unwrap().display());
            s
        }
        None => {
            let sketch = Arc::new(Sketch::new(opts.sketch_bytes));
            eprintln!("  pass 1 of 2: sketch of every position ({} MB, {} threads)", sketch.bytes() >> 20, opts.threads);
            let s1 = sketch.clone();
            for_each_game(
                srcs,
                opts.threads,
                opts.limit_games,
                "pass 1",
                || (),
                move |_, g: &Game| {
                    for &(k, _) in &g.path {
                        s1.add(k);
                    }
                    s1.add(g.last);
                },
                |_| (),
            )?;
            if let Some(p) = &opts.sketch_cache {
                sketch.save(p)?;
            }
            Arc::try_unwrap(sketch).ok().expect("sketch still shared")
        }
    });

    // Pass 2. One shared copy of the counts, in shards; each worker batches its updates
    // and adds them to the shards now and then. A move is counted only from a candidate
    // position, and only into a position that could reach `min_edge` games: a move can't
    // be played more often than its position is reached, so nothing listable is lost.
    eprintln!("  pass 2 of 2: exact counts for positions with ≥ {} games", opts.min_games);
    let min = opts.min_games.min(255) as u8;
    let min_edge = opts.min_edge.clamp(1, 255) as u8;
    type Maps = (AHashMap<u64, u32>, AHashMap<u64, EdgeC>);
    const SHARDS: usize = 256;
    let shards: Arc<Vec<std::sync::Mutex<Maps>>> = Arc::new((0..SHARDS).map(|_| std::sync::Mutex::new(Maps::default())).collect());
    let shard = |k: u64| (mix(k) >> 56) as usize % SHARDS;
    let flush = {
        let shards = shards.clone();
        move |local: &mut Maps| {
            let mut by: Vec<Maps> = (0..SHARDS).map(|_| Maps::default()).collect();
            for (k, v) in local.0.drain() {
                by[shard(k)].0.insert(k, v);
            }
            for (k, v) in local.1.drain() {
                by[shard(k)].1.insert(k, v);
            }
            for (i, (n, e)) in by.into_iter().enumerate() {
                if n.is_empty() && e.is_empty() {
                    continue;
                }
                let mut s = shards[i].lock().unwrap();
                for (k, v) in n {
                    *s.0.entry(k).or_insert(0) += v;
                }
                for (k, v) in e {
                    s.1.entry(k).or_default().merge(&v);
                }
            }
        }
    };
    let flush = Arc::new(flush);
    let (f1, f2) = (flush.clone(), flush.clone());
    let s2 = sketch.clone();
    let (_, games) = for_each_game(
        srcs,
        opts.threads,
        opts.limit_games,
        "pass 2",
        || -> Maps { (AHashMap::new(), AHashMap::new()) },
        move |local: &mut Maps, g: &Game| {
            for (i, &(k, m)) in g.path.iter().enumerate() {
                if s2.estimate(k) >= min {
                    *local.0.entry(k).or_insert(0) += 1;
                    let child = g.path.get(i + 1).map(|p| p.0).unwrap_or(g.last);
                    if s2.estimate(child) >= min_edge {
                        local.1.entry(edge_key(k, m)).or_default().add_result(g.result);
                    }
                }
            }
            if s2.estimate(g.last) >= min {
                *local.0.entry(g.last).or_insert(0) += 1;
            }
            if local.0.len() + local.1.len() > 2_000_000 {
                f1(local);
            }
        },
        move |mut local: Maps| f2(&mut local),
    )?;
    drop(sketch);
    drop(flush);
    let shards = Arc::try_unwrap(shards).ok().expect("shards still shared");
    let (mut nodes, mut edges) = (AHashMap::new(), AHashMap::new());
    for s in shards {
        let (n, e) = s.into_inner().unwrap();
        nodes.extend(n);
        edges.extend(e);
    }
    eprintln!("  pooled: {} candidate positions, {} moves from them", nodes.len(), edges.len());
    Ok(Counts::exact(nodes, edges, games))
}

/// How the deep walk follows lines.
pub struct Follow {
    /// A band position with fewer games than this also takes the pooled replies (50 / 3% ≈ 1,700:
    /// below it the band's games can't show every reply the app would teach)
    pub trust: u32,
    /// Pooled positions need at least this many games
    pub min_pool: u32,
    /// Replies followed: at least this share of the position's games …
    pub follow_pct: f64,
    /// … and this many games (the app's reply rule)
    pub follow_min: u32,
    /// Share for the very first move (the app's root rule for Black)
    pub root_pct: f64,
    /// On the repertoire side's turn in a position the band has, other moves with at least this share
    /// (and `follow_min` games) lead on too, for lines where you chose a popular move over the default.
    /// 0: the default only.
    pub own_pct: f64,
    /// … only in the first this many plies, where repertoire choices are made
    pub own_plies: u32,
}

/// A deep position: pooled counts, the opening it belongs to, and the move the
/// repertoire side's walk played there (the app must suggest the same one).
#[derive(Clone, Debug)]
pub struct Deep {
    pub node: RawNode,
    pub o: Option<u32>,
    pub d: Option<String>,
}

/// The default move at a position, from whatever evaluations exist (the app's rule: the
/// most-played move within 30 cp of the best); the most-played move when the position has none.
pub fn default_of(pos: &Chess, n: &RawNode, ev: &Evals) -> Option<String> {
    let Some(e) = ev.get(&n.epd) else { return n.m.first().map(|m| m.0.clone()) };
    let scored: Vec<(String, Option<i32>)> = n
        .m
        .iter()
        .map(|(u, ..)| {
            let cp = parse_uci(pos, u).and_then(|m| {
                let mut c = pos.clone();
                c.play_unchecked(m);
                ev.get(&epd(&c)).map(|x| x.cp)
            });
            (u.clone(), cp)
        })
        .collect();
    let best = e.pv.first().and_then(|u| parse_uci(pos, u)).map(|m| crate::chess::uci(&m)).unwrap_or_default();
    Some(traps::default_move(pos.turn() == Color::White, e.cp, &scored, &best))
}

fn teachable<'a>(n: &'a RawNode, pct: f64, min: u32) -> impl Iterator<Item = &'a str> + 'a {
    n.m.iter().filter(move |(_, g, ..)| *g >= min && *g as f64 >= pct * n.g as f64).map(|m| m.0.as_str())
}

/// Walk one band's lines for one side, as the app generates them, and collect the pooled
/// positions those lines need past the band's own data (into `out`, by EPD).
///
/// The band's tree is left as it is. On the repertoire side's turn only its default move is
/// followed (the band's where the band has the position, else the pooled one); on the other
/// side's turn every teachable reply: the band's, and where the band has fewer than `trust`
/// games, also the pooled ones. A position the band lacks takes the pooled counts, if at least
/// `min_pool` games of every rating reach it. Those pooled positions, and the pooled counts of
/// thin band positions the walk passes, are the deep data. Lines you play off the default move
/// get no deep data past that move, unless it has at least `own_pct` of the games in a position
/// the band has.
pub fn deep_walk(
    band: &[RawNode],
    pooled: &AHashMap<&str, &RawNode>,
    f: &Follow,
    white: bool,
    band_ev: &Evals,
    ev: &Evals,
    named: &std::collections::HashMap<String, u32>,
    out: &mut AHashMap<String, Deep>,
) {
    let bi: AHashMap<&str, &RawNode> = band.iter().map(|n| (n.epd.as_str(), n)).collect();
    let pool = |e: &str| pooled.get(e).copied().filter(|n| n.g >= f.min_pool);
    let Some(root) = band.first() else { return };
    let mut seen = AHashSet::new();
    let mut q = VecDeque::new();
    seen.insert(root.epd.clone());
    q.push_back((root.epd.clone(), 0u32, named.get(&root.epd).copied()));
    while let Some((e, ply, o)) = q.pop_front() {
        let Some(pos) = parse(&e) else { continue };
        let b = bi.get(e.as_str()).copied();
        let p = pool(&e);
        let mine = (pos.turn() == Color::White) == white;
        // the pooled counts this position adds, if any
        let deep = match (b, p) {
            (None, Some(p)) => Some(p),
            (Some(b), Some(p)) if b.g < f.trust => Some(p),
            _ => None,
        };
        let mut next: Vec<String> = Vec::new();
        if mine {
            let d = match b {
                Some(b) => default_of(&pos, b, band_ev),
                None => p.and_then(|p| default_of(&pos, p, ev)),
            };
            if let Some(d) = d {
                if b.is_none() {
                    if let Some(p) = p {
                        out.entry(e.clone()).or_insert_with(|| Deep { node: RawNode { pooled: true, ..p.clone() }, o, d: None }).d.get_or_insert(d.clone());
                    }
                }
                next.push(d);
            }
            // popular alternatives you may have chosen instead, where the band has the position (choices
            // are made early; past the band's data only the default leads on, or the data compounds)
            if f.own_pct > 0.0 && b.is_some() && ply < f.own_plies {
                for n in [b, deep].into_iter().flatten() {
                    for u in teachable(n, f.own_pct, f.follow_min) {
                        if !next.iter().any(|x| x == u) {
                            next.push(u.to_string());
                        }
                    }
                }
            }
        } else {
            let pct = if ply == 0 { f.root_pct } else { f.follow_pct };
            if let Some(b) = b {
                next.extend(teachable(b, pct, f.follow_min).map(String::from));
            }
            if let Some(d) = deep {
                for u in teachable(d, pct, f.follow_min) {
                    if !next.iter().any(|x| x == u) {
                        next.push(u.to_string());
                    }
                }
            }
        }
        if let Some(d) = deep {
            out.entry(e.clone()).or_insert_with(|| Deep { node: RawNode { pooled: true, ..d.clone() }, o, d: None });
        }
        if ply as usize >= games::PLIES {
            continue;
        }
        for u in next {
            let Some(m) = parse_uci(&pos, &u) else { continue };
            let mut c = pos.clone();
            c.play_unchecked(m);
            let ce = epd(&c);
            if seen.contains(&ce) || (!bi.contains_key(ce.as_str()) && pool(&ce).is_none()) {
                continue;
            }
            seen.insert(ce.clone());
            let co = named.get(&ce).copied().or(o);
            q.push_back((ce, ply + 1, co));
        }
    }
}

/// The pooled tree from exact counts.
pub fn rebuild(c: &Counts, min_games: u32, min_edge: u32) -> Vec<RawNode> {
    games::rebuild(c, min_games, min_edge)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chess::key;
    use shakmaty::{Chess, Position};

    #[test]
    fn sketch_never_undercounts() {
        let s = Sketch::new(1 << 12); // tiny, so cells collide a lot
        let mut truth = AHashMap::new();
        for i in 0..20_000u64 {
            let k = mix(i % 3000) ^ 0x55;
            s.add(k);
            *truth.entry(k).or_insert(0u32) += 1;
        }
        for (k, n) in truth {
            assert!(s.estimate(k) as u32 >= n.min(255), "estimate below the true count");
        }
    }

    #[test]
    fn sketch_saturates() {
        let s = Sketch::new(1 << 10);
        for _ in 0..1000 {
            s.add(7);
        }
        assert_eq!(s.estimate(7), 255);
    }

    fn pgn(games: &[(u32, u32, &str, &str)]) -> String {
        games
            .iter()
            .map(|(w, b, res, moves)| format!("[Event \"Rated Blitz game\"]\n[WhiteElo \"{w}\"]\n[BlackElo \"{b}\"]\n[TimeControl \"300+0\"]\n[Result \"{res}\"]\n\n{moves} {res}\n\n"))
            .collect()
    }

    #[test]
    fn pooled_count_is_exact_and_takes_every_rating() {
        let dir = std::env::temp_dir().join(format!("ply-pooled-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut g = vec![];
        for _ in 0..30 {
            g.push((1000, 2400, "1-0", "1. e4 e5 2. Nf3")); // mixed ratings: no band takes these
        }
        for _ in 0..12 {
            g.push((1500, 1500, "0-1", "1. e4 c5"));
        }
        g.push((1500, 1500, "1/2-1/2", "1. d4 d5"));
        let path = dir.join("g.pgn.zst");
        std::fs::write(&path, zstd::encode_all(pgn(&g).as_bytes(), 3).unwrap()).unwrap();
        let c = count(&[path.to_string_lossy().into_owned()], &Opts { min_games: 10, min_edge: 1, sketch_bytes: 1 << 16, threads: 3, limit_games: 0, sketch_cache: None }).unwrap();
        let start = Chess::default();
        assert_eq!(c.node(key(&start)), 43);
        let tree = rebuild(&c, 10, 1);
        let root = &tree[0];
        assert_eq!(root.g, 43);
        assert_eq!(root.m[0], ("e2e4".to_string(), 42, 30, 0, 12));
        // d4 has 1 game: listed (min_edge 1) but its position is below 10 games, so not a node
        assert!(root.m.iter().any(|m| m.0 == "d2d4"));
        let mut after_d4 = start.clone();
        after_d4.play_unchecked(parse_uci(&start, "d2d4").unwrap());
        assert!(tree.iter().all(|n| n.epd != epd(&after_d4)));
        let after_e4 = tree.iter().find(|n| n.ply == 1).unwrap();
        assert_eq!(after_e4.g, 42);
        assert_eq!(after_e4.m.iter().map(|m| (m.0.as_str(), m.1)).collect::<Vec<_>>(), vec![("e7e5", 30), ("c7c5", 12)]);
        // moves into positions below min_edge are not counted; the rest are unchanged
        let sk = dir.join("sketch.bin");
        let opts = Opts { min_games: 10, min_edge: 10, sketch_bytes: 1 << 16, threads: 2, limit_games: 0, sketch_cache: Some(sk.clone()) };
        let c2 = count(&[path.to_string_lossy().into_owned()], &opts).unwrap();
        let t2 = rebuild(&c2, 10, 10);
        assert!(t2[0].m.iter().all(|m| m.0 != "d2d4"));
        assert_eq!(t2[0].m[0], ("e2e4".to_string(), 42, 30, 0, 12));
        // a second run reads the saved sketch and gives the same counts
        assert!(sk.exists());
        let c3 = count(&[path.to_string_lossy().into_owned()], &opts).unwrap();
        assert_eq!(rebuild(&c3, 10, 10).len(), t2.len());
        assert_eq!(c3.node(key(&start)), 43);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn sketch_round_trips_through_a_file() {
        let s = Sketch::new(1 << 12);
        for k in 0..500u64 {
            for _ in 0..(k % 7) {
                s.add(k);
            }
        }
        let p = std::env::temp_dir().join(format!("ply-sketch-{}.bin", std::process::id()));
        s.save(&p).unwrap();
        let t = Sketch::load(&p, 1 << 12).unwrap();
        assert!((0..500u64).all(|k| s.estimate(k) == t.estimate(k)));
        assert!(Sketch::load(&p, 1 << 13).is_none(), "a different size is not reused");
        std::fs::remove_file(&p).ok();
    }

    /// A node from a list of SAN moves, with the given games and moves (UCI, games).
    fn node(sans: &str, g: u32, m: &[(&str, u32)]) -> RawNode {
        let mut p = Chess::default();
        for s in sans.split_whitespace() {
            let mv = s.parse::<shakmaty::san::San>().unwrap().to_move(&p).unwrap();
            p.play_unchecked(mv);
        }
        RawNode { epd: epd(&p), g, ply: sans.split_whitespace().count() as u8, m: m.iter().map(|(u, n)| (u.to_string(), *n, 0, 0, 0)).collect(), pooled: false }
    }

    fn idx(p: &[RawNode]) -> AHashMap<&str, &RawNode> {
        p.iter().map(|n| (n.epd.as_str(), n)).collect()
    }
    const F: Follow = Follow { trust: 1_700, min_pool: 50, follow_pct: 0.03, follow_min: 50, root_pct: 0.01, own_pct: 0.0, own_plies: 10 };

    fn walk(band: &[RawNode], pooled: &[RawNode], white: bool) -> AHashMap<String, Deep> {
        let mut out = AHashMap::new();
        deep_walk(band, &idx(pooled), &F, white, &Evals::default(), &Evals::default(), &Default::default(), &mut out);
        out
    }
    fn e(s: &str) -> String {
        node(s, 0, &[]).epd
    }

    #[test]
    fn deep_data_continues_lines_past_the_band() {
        // the band knows 1.e4 c5 (thin: 300 games), the pooled data goes on
        let band = vec![node("", 10_000, &[("e2e4", 9_000)]), node("e4", 9_000, &[("c7c5", 2_000)]), node("e4 c5", 300, &[("g1f3", 250)])];
        let pooled = vec![
            node("e4 c5", 200_000, &[("g1f3", 150_000), ("b1c3", 40_000)]),
            node("e4 c5 Nf3", 150_000, &[("d7d6", 60_000), ("b8c6", 50_000), ("a7a6", 1_000)]),
            node("e4 c5 Nc3", 40_000, &[("b8c6", 20_000)]),
            node("e4 c5 Nf3 d6", 60_000, &[("d2d4", 50_000)]),
            node("e4 c5 Nf3 Nc6", 50_000, &[("d2d4", 40_000)]),
            node("e4 c5 Nf3 a6", 1_000, &[]),
        ];
        // Black's repertoire: White's replies, Black's default (d6: most played, no evals)
        let b = walk(&band, &pooled, false);
        // the thin band position adds its pooled counts (for Nc3, a reply the band can't show)
        assert!(b.contains_key(&e("e4 c5")));
        assert!(b.contains_key(&e("e4 c5 Nc3")), "a reply only the pooled counts show");
        assert!(b.contains_key(&e("e4 c5 Nf3")));
        assert_eq!(b[&e("e4 c5 Nf3")].d.as_deref(), Some("d7d6"), "Black's move in the deep part");
        assert!(b.contains_key(&e("e4 c5 Nf3 d6")));
        assert!(!b.contains_key(&e("e4 c5 Nf3 Nc6")), "Black's non-default move doesn't lead on");
        // White's repertoire: White plays the band's default (Nf3), every Black reply ≥ 3%
        let w = walk(&band, &pooled, true);
        assert!(w.contains_key(&e("e4 c5 Nf3 d6")) && w.contains_key(&e("e4 c5 Nf3 Nc6")));
        assert!(!w.contains_key(&e("e4 c5 Nf3 a6")), "a 0.7% reply isn't followed");
        assert!(!w.contains_key(&e("e4 c5 Nc3")), "White's non-default move isn't followed");
        // every deep node is marked pooled; band positions with ≥ trust games aren't deep
        assert!(w.values().all(|d| d.node.pooled));
        assert!(!w.contains_key(&e("e4")));
    }

    #[test]
    fn popular_alternatives_of_yours_lead_on_too() {
        // the band has 1.e4 c5 (thin), so your alternatives there lead on
        let band = vec![node("", 10_000, &[("e2e4", 9_000)]), node("e4", 9_000, &[("c7c5", 9_000)]), node("e4 c5", 1_000, &[("g1f3", 700), ("b1c3", 200)])];
        let pooled = vec![
            node("e4 c5", 200_000, &[("g1f3", 150_000), ("b1c3", 40_000), ("a2a3", 1_000)]),
            node("e4 c5 Nf3", 150_000, &[]),
            node("e4 c5 Nc3", 40_000, &[("b8c6", 30_000)]),
            node("e4 c5 Nc3 Nc6", 30_000, &[]),
            node("e4 c5 a3", 1_000, &[]),
        ];
        let mut out = AHashMap::new();
        let f = Follow { own_pct: 0.03, ..F };
        deep_walk(&band, &idx(&pooled), &f, true, &Evals::default(), &Evals::default(), &Default::default(), &mut out);
        assert!(out.contains_key(&e("e4 c5 Nc3 Nc6")), "Nc3 (20%) is followed although Nf3 is the default");
        assert!(!out.contains_key(&e("e4 c5 a3")), "a 0.5% move is not");
        // past the band's data, only the default leads on: after 2.Nc3 Nc6 (pooled only) no alternatives
        let pooled2 = vec![node("e4 c5 Nc3 Nc6", 30_000, &[("g1f3", 20_000), ("g2g3", 9_000)]), node("e4 c5 Nc3 Nc6 Nf3", 20_000, &[]), node("e4 c5 Nc3 Nc6 g3", 9_000, &[])];
        let all: Vec<RawNode> = pooled.iter().chain(&pooled2).filter(|n| n.epd != e("e4 c5 Nc3 Nc6") || n.g == 30_000).cloned().collect();
        let mut out2 = AHashMap::new();
        deep_walk(&band, &idx(&all), &f, true, &Evals::default(), &Evals::default(), &Default::default(), &mut out2);
        assert!(out2.contains_key(&e("e4 c5 Nc3 Nc6 Nf3")));
        assert!(!out2.contains_key(&e("e4 c5 Nc3 Nc6 g3")), "no alternatives past the band's data");
    }

    #[test]
    fn rare_pooled_positions_are_left_out() {
        let band = vec![node("", 10_000, &[("e2e4", 9_000)]), node("e4", 9_000, &[("c7c5", 9_000)])];
        let pooled = vec![node("e4 c5", 40, &[])];
        assert!(walk(&band, &pooled, true).is_empty());
    }
}
