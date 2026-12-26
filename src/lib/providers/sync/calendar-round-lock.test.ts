import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { syncCalendar } from "./calendar.ts";
import { fakeSupabase } from "./fake-supabase.ts";
import type { SyncContext } from "./context.ts";
import type { ProviderFixture, SportsDataProvider } from "../types.ts";

/**
 * Le verrouillage d'une journée se calcule sur son PREMIER match, jamais sur
 * chaque match pris isolément (demande de l'hôte, 20 décembre — avant ce
 * correctif, un Duel posé contre un joueur devenait visible dès le coup
 * d'envoi d'UN SEUL match de la journée, pas forcément le sien, et un match
 * tardif restait ouvert au pari après que d'autres aient déjà commencé).
 */

const SEASON = "s1";
const COMPETITION = "c1";
const ROUND = "r1";

function incoming(home: string, away: string, id: string, kickoffAt: string): ProviderFixture {
  return {
    externalId: id,
    kickoffAt,
    kickoffPrecise: true,
    status: "scheduled",
    homeTeam: { externalId: `e-${home}`, name: home, aliases: [] },
    awayTeam: { externalId: `e-${away}`, name: away, aliases: [] },
    homeScore: null,
    awayScore: null,
    minute: null,
    venue: null,
    roundLabel: null,
  };
}

function provider(fixtures: ProviderFixture[]): SportsDataProvider {
  return {
    name: "espn",
    dailyQuota: null,
    getFixtures: async () => ({ provider: "espn", data: fixtures, requestsUsed: 1, warnings: [] }),
    getLiveScores: async () => ({ provider: "espn", data: [], requestsUsed: 1, warnings: [] }),
    getStandings: async () => ({ provider: "espn", data: [], requestsUsed: 1, warnings: [] }),
  };
}

function seedTeam(id: string, name: string) {
  return { id, code: id.toUpperCase(), name, short_name: name, city: null };
}

function teamRef(id: string, name: string) {
  return { id, code: id.toUpperCase(), name, shortName: name, city: null };
}

function seed() {
  const teams = ["t1", "t2", "t3", "t4", "t5", "t6"].map((id) => seedTeam(id, id));
  return {
    sports: [{ id: "sp-rugby", code: "rugby", name: "Rugby" }],
    competitions: [{ id: COMPETITION, sport_id: "sp-rugby", code: "top14", name: "Top 14" }],
    seasons: [{ id: SEASON, label: "2026/2027", competition_id: COMPETITION, status: "active" }],
    rounds: [{ id: ROUND, season_id: SEASON, number: 9, name: "J9", status: "upcoming" }],
    // Les trois matchs partagent encore l'horaire-placeholder (14h, non
    // confirmé) et un verrouillage figé sur cet horaire — exactement l'état
    // laissé par la panne de synchro du 15 novembre au 20 décembre.
    // `season_id` à plat : le faux client ne fait aucune jointure, il ne
    // sait flatter que ce que la ligne porte déjà (`fake-supabase.ts`) — le
    // vrai schéma, lui, ne porte cette colonne que sur `rounds`.
    fixtures: [
      {
        id: "f1", round_id: ROUND, season_id: SEASON, home_team_id: "t1", away_team_id: "t2",
        kickoff_at: "2026-11-07T14:00:00.000Z", kickoff_confirmed: false,
        locks_at: "2026-11-07T13:55:00.000Z", status: "scheduled",
        home_score: null, away_score: null, minute: null, venue: null,
        data_source: "espn", last_synced_at: null,
      },
      {
        id: "f2", round_id: ROUND, season_id: SEASON, home_team_id: "t3", away_team_id: "t4",
        kickoff_at: "2026-11-07T14:00:00.000Z", kickoff_confirmed: false,
        locks_at: "2026-11-07T13:55:00.000Z", status: "scheduled",
        home_score: null, away_score: null, minute: null, venue: null,
        data_source: "espn", last_synced_at: null,
      },
      {
        id: "f3", round_id: ROUND, season_id: SEASON, home_team_id: "t5", away_team_id: "t6",
        kickoff_at: "2026-11-07T14:00:00.000Z", kickoff_confirmed: false,
        locks_at: "2026-11-07T13:55:00.000Z", status: "scheduled",
        home_score: null, away_score: null, minute: null, venue: null,
        data_source: "espn", last_synced_at: null,
      },
    ],
    teams,
    season_teams: teams.map((t) => ({ season_id: SEASON, team_id: t.id })),
    external_refs: [
      { provider: "espn", entity_type: "competition", entity_id: COMPETITION, external_id: "999" },
    ],
    sync_runs: [], events: [],
  };
}

function context(sb: unknown, fixtures: ProviderFixture[]): SyncContext {
  const chain = { providers: [provider(fixtures)], skipped: [] };
  return {
    sb,
    season: { id: SEASON, label: "2026/2027", competitionId: COMPETITION, startsOn: "2026-08-20", endsOn: null },
    settings: [],
    teams: ["t1", "t2", "t3", "t4", "t5", "t6"].map((id) => teamRef(id, id)),
    aliases: {},
    chain, chainFor: () => chain, lockMinutes: 5, apisportsUsedToday: 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe("verrouillage d'une journée sur son premier match", () => {
  test("confirmer les 3 horaires réaligne les 3 verrouillages sur le plus matinal", async () => {
    const fake = fakeSupabase(seed());
    const matchs = [
      incoming("t1", "t2", "m1", "2026-11-07T13:00:00.000Z"), // le plus tôt
      incoming("t3", "t4", "m2", "2026-11-07T15:30:00.000Z"),
      incoming("t5", "t6", "m3", "2026-11-07T18:00:00.000Z"),
    ];

    await syncCalendar(context(fake.client, matchs));

    const locks = (fake.db.fixtures as Array<{ id: string; locks_at: string }>)
      .map((f) => [f.id, f.locks_at] as const)
      .sort(([a], [b]) => a.localeCompare(b));

    // 13h00 − 5 min = 12h55, pour LES TROIS matchs, pas seulement f1.
    assert.deepEqual(locks, [
      ["f1", "2026-11-07T12:55:00.000Z"],
      ["f2", "2026-11-07T12:55:00.000Z"],
      ["f3", "2026-11-07T12:55:00.000Z"],
    ]);
  });

  test("confirmer seulement le match le plus tardif ne change rien : il n'est pas le premier", async () => {
    const fake = fakeSupabase(seed());
    // Seul m2 (15h30) est renvoyé cette fois — f1 et f3 restent sur leur
    // placeholder non confirmé.
    const matchs = [incoming("t3", "t4", "m2", "2026-11-07T15:30:00.000Z")];

    await syncCalendar(context(fake.client, matchs));

    const byId = Object.fromEntries(
      (fake.db.fixtures as Array<{ id: string; locks_at: string; kickoff_confirmed: boolean }>)
        .map((f) => [f.id, f]),
    );

    // Un seul horaire confirmé (15h30) : c'est lui qui fait référence tant
    // qu'aucun autre n'est confirmé — mais f1/f3 gardent leur placeholder.
    assert.equal(byId.f2.kickoff_confirmed, true);
    assert.equal(byId.f1.locks_at, "2026-11-07T15:25:00.000Z");
    assert.equal(byId.f2.locks_at, "2026-11-07T15:25:00.000Z");
    assert.equal(byId.f3.locks_at, "2026-11-07T15:25:00.000Z");
  });

  test("confirmer ensuite un match plus matinal réaligne de nouveau tout le monde", async () => {
    const fake = fakeSupabase(seed());
    await syncCalendar(context(fake.client, [incoming("t3", "t4", "m2", "2026-11-07T15:30:00.000Z")]));

    // Second passage : m1 (13h) arrive enfin, plus tôt que m2.
    await syncCalendar(context(fake.client, [incoming("t1", "t2", "m1", "2026-11-07T13:00:00.000Z")]));

    const byId = Object.fromEntries(
      (fake.db.fixtures as Array<{ id: string; locks_at: string }>).map((f) => [f.id, f]),
    );
    assert.equal(byId.f1.locks_at, "2026-11-07T12:55:00.000Z");
    assert.equal(byId.f2.locks_at, "2026-11-07T12:55:00.000Z");
    assert.equal(byId.f3.locks_at, "2026-11-07T12:55:00.000Z");
  });

  test("une resynchro SANS rien de nouveau ne défait jamais le verrouillage commun déjà posé", async () => {
    // Régression du 26 décembre, constatée en prod : `planCalendarUpdate`
    // recalcule lui-même un `locks_at` INDIVIDUEL dès qu'il diverge du coup
    // d'envoi propre à CE match (reconcile.ts) — exactement ce que le
    // verrouillage commun fait exprès. Sans redéclencher `reconcileRoundLocks`
    // à chaque fois qu'UN SEUL match dérive ainsi, chaque synchro
    // quotidienne suivante redonnait en silence à chaque match son propre
    // verrouillage, un par un, au fil des jours — le Duel vu avant l'heure
    // par Hugo n'était donc pas corrigé durablement par le 20 décembre.
    const fake = fakeSupabase(seed());
    const matchs = [
      incoming("t1", "t2", "m1", "2026-11-07T13:00:00.000Z"),
      incoming("t3", "t4", "m2", "2026-11-07T15:30:00.000Z"),
      incoming("t5", "t6", "m3", "2026-11-07T18:00:00.000Z"),
    ];

    await syncCalendar(context(fake.client, matchs)); // premier passage : réaligne tout sur 12h55
    await syncCalendar(context(fake.client, matchs)); // second passage : RIEN de neuf chez le fournisseur
    await syncCalendar(context(fake.client, matchs)); // troisième, pour être sûr que ça tient

    const locks = (fake.db.fixtures as Array<{ id: string; locks_at: string }>)
      .map((f) => [f.id, f.locks_at] as const)
      .sort(([a], [b]) => a.localeCompare(b));

    assert.deepEqual(locks, [
      ["f1", "2026-11-07T12:55:00.000Z"],
      ["f2", "2026-11-07T12:55:00.000Z"],
      ["f3", "2026-11-07T12:55:00.000Z"],
    ]);
  });
});
