-- Ply is openings only (Dec 2026): games are no longer imported or synced (app/src/lib/db.ts,
-- version 5), so the games table goes. Run once in the Supabase SQL editor.
drop table if exists public.games;
