/**
 * Les lectures et écritures de la table `fixtures` pour la synchronisation.
 * Isolé ici pour que la logique (`reconcile.ts`) reste pure et testable.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { FixtureStatus } from "@/lib/types";
import type { FixturePatch, StoredFixture, StoredRound } from "../reconcile.ts";
import { computeRoundLocksAt } from "../schedule.ts";

const FIXTURE_COLUMNS =
  "id, round_id, home_team_id, away_team_id, kickoff_at, kickoff_confirmed, locks_at, " +
  "status, home_score, away_score, minute, venue, data_source, last_synced_at";

interface FixtureRow {
  id: string;
  round_id: string;
  home_team_id: string;
  away_team_id: string;
  kickoff_at: string;
  kickoff_confirmed: boolean;
  locks_at: string;
  status: FixtureStatus;
  home_score: number | null;
  away_score: number | null;
  minute: number | null;
  venue: string | null;
  data_source: string | null;
  last_synced_at: string | null;
}

function toStored(row: FixtureRow): StoredFixture {
  return {
    id: row.id,
    roundId: row.round_id,
    homeTeamId: row.home_team_id,
    awayTeamId: row.away_team_id,
    kickoffAt: new Date(row.kickoff_at).toISOString(),
    kickoffConfirmed: row.kickoff_confirmed,
    locksAt: new Date(row.locks_at).toISOString(),
    status: row.status,
    homeScore: row.home_score,
    awayScore: row.away_score,
    minute: row.minute,
    venue: row.venue,
    dataSource: row.data_source,
    lastSyncedAt: row.last_synced_at,
  };
}

/** Tous les matchs d'une saison. 182 lignes au maximum : une seule requête. */
export async function loadSeasonFixtures(
  sb: SupabaseClient,
  seasonId: string,
): Promise<StoredFixture[]> {
  const { data, error } = await sb
    .from("fixtures")
    .select(`${FIXTURE_COLUMNS}, rounds!inner(season_id)`)
    .eq("rounds.season_id", seasonId)
    .order("kickoff_at");
  if (error) throw error;
  return ((data ?? []) as unknown as FixtureRow[]).map(toStored);
}

/** Les matchs d'une saison dont le coup d'envoi tombe dans une plage. */
export async function loadFixturesBetween(
  sb: SupabaseClient,
  seasonId: string,
  fromIso: string,
  toIso: string,
): Promise<StoredFixture[]> {
  const { data, error } = await sb
    .from("fixtures")
    .select(`${FIXTURE_COLUMNS}, rounds!inner(season_id)`)
    .eq("rounds.season_id", seasonId)
    .gte("kickoff_at", fromIso)
    .lte("kickoff_at", toIso)
    .order("kickoff_at");
  if (error) throw error;
  return ((data ?? []) as unknown as FixtureRow[]).map(toStored);
}

export async function loadSeasonRounds(
  sb: SupabaseClient,
  seasonId: string,
): Promise<StoredRound[]> {
  const { data, error } = await sb
    .from("rounds")
    .select("id, number, name, starts_at, ends_at")
    .eq("season_id", seasonId)
    .order("number");
  if (error) throw error;
  return (data ?? []).map((r) => ({
    id: r.id,
    number: r.number,
    name: r.name,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
  }));
}

export async function applyFixturePatch(
  sb: SupabaseClient,
  fixtureId: string,
  patch: FixturePatch,
): Promise<void> {
  const { error } = await sb
    .from("fixtures")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", fixtureId);
  if (error) throw error;
}

/**
 * Recalcule `locks_at` pour CHAQUE match des journées données, à partir du
 * coup d'envoi du premier match de chacune (`computeRoundLocksAt`) — jamais
 * du coup d'envoi propre à chaque match. Appelée après toute écriture qui
 * aurait pu changer le match le plus tôt d'une journée (confirmation
 * d'horaire, création d'un match) : sans ce rattrapage, les six autres
 * matchs garderaient un verrouillage individuel périmé.
 *
 * Idempotente : ne réécrit que les lignes dont `locks_at` a réellement
 * changé, jamais toutes à chaque passage.
 */
export async function reconcileRoundLocks(
  sb: SupabaseClient,
  roundIds: readonly string[],
  lockMinutes: number,
): Promise<number> {
  const ids = [...new Set(roundIds)];
  if (ids.length === 0) return 0;

  const { data, error } = await sb
    .from("fixtures")
    .select("id, round_id, kickoff_at, kickoff_confirmed, locks_at")
    .in("round_id", ids);
  if (error) throw error;

  const byRound = new Map<string, Array<{ id: string; kickoff_at: string; kickoff_confirmed: boolean; locks_at: string }>>();
  for (const row of data ?? []) {
    const bucket = byRound.get(row.round_id as string);
    if (bucket) bucket.push(row as never);
    else byRound.set(row.round_id as string, [row as never]);
  }

  let updated = 0;
  for (const [, fixtures] of byRound) {
    if (fixtures.length === 0) continue;
    // Un horaire confirmé prime sur un horaire provisoire (souvent identique
    // pour tous les matchs d'une journée pas encore synchronisée, donc sans
    // valeur pour désigner un « premier » match réel) — mais s'il n'y en a
    // encore aucun, on fait avec ce qu'il y a, exactement comme avant ce
    // correctif : rien n'est perdu.
    const confirmed = fixtures.filter((f) => f.kickoff_confirmed);
    const reference = confirmed.length > 0 ? confirmed : fixtures;
    const target = computeRoundLocksAt(
      reference.map((f) => f.kickoff_at),
      lockMinutes,
    );

    for (const fixture of fixtures) {
      if (new Date(fixture.locks_at).getTime() === new Date(target).getTime()) continue;
      const { error: updateError } = await sb
        .from("fixtures")
        .update({ locks_at: target, updated_at: new Date().toISOString() })
        .eq("id", fixture.id);
      if (updateError) throw updateError;
      updated += 1;
    }
  }

  return updated;
}

export interface NewFixture {
  round_id: string;
  home_team_id: string;
  away_team_id: string;
  kickoff_at: string;
  kickoff_confirmed: boolean;
  locks_at: string;
  status: FixtureStatus;
  venue: string | null;
  data_source: string;
}

export async function insertFixtures(
  sb: SupabaseClient,
  rows: NewFixture[],
): Promise<{ id: string; home_team_id: string; away_team_id: string }[]> {
  if (rows.length === 0) return [];
  const { data, error } = await sb
    .from("fixtures")
    .insert(rows.map((r) => ({ ...r, last_synced_at: new Date().toISOString() })))
    .select("id, home_team_id, away_team_id");
  if (error) throw error;
  return data ?? [];
}

export interface NewRound {
  season_id: string;
  number: number;
  name: string;
  starts_at: string;
  ends_at: string;
}

export async function insertRounds(
  sb: SupabaseClient,
  rows: NewRound[],
): Promise<StoredRound[]> {
  if (rows.length === 0) return [];
  const { data, error } = await sb
    .from("rounds")
    .insert(rows.map((r) => ({ ...r, status: "upcoming" })))
    .select("id, number, name, starts_at, ends_at");
  if (error) throw error;
  return (data ?? []).map((r) => ({
    id: r.id,
    number: r.number,
    name: r.name,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
  }));
}
