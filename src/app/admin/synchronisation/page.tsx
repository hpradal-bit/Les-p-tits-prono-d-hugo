import type { Metadata } from "next";
import { Card, Label } from "@/components/ui";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadSettings, setting } from "@/lib/settings";
import { SyncButtons, type SeasonChoice } from "./_components/sync-buttons";

export const metadata: Metadata = { title: "Synchronisation — Admin" };
export const dynamic = "force-dynamic";

/**
 * L'écran qui répond à « d'où viennent les scores, et est-ce que ça marche ? ».
 *
 * Il existe pour une raison précise : sans lui, la seule façon de déclencher
 * une synchronisation était d'appeler une route HTTP avec un secret partagé.
 * Le jour où le planificateur tombe — un samedi soir de préférence — cette
 * manipulation n'est pas tenable. L'alternative serait de saisir les scores à
 * la main, ce que ce projet refuse.
 */

const KIND_LABELS: Record<string, string> = {
  calendar: "Calendrier",
  live: "Scores",
  standings: "Classement",
};

const STATUS_LABELS: Record<string, string> = {
  success: "✅",
  partial: "⚠️",
  failed: "⛔️",
  skipped: "⏭️",
};

function minutesSince(iso: string): number {
  return Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
}

function ago(iso: string): string {
  const minutes = minutesSince(iso);
  if (minutes < 1) return "à l'instant";
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `il y a ${hours} h`;
  return `il y a ${Math.round(hours / 24)} j`;
}

export default async function SynchronisationPage() {
  const admin = createAdminClient();

  const [settings, runsResult, refsResult, fixturesResult, seasonsResult] = await Promise.all([
    loadSettings(admin),
    admin
      .from("sync_runs")
      .select("kind, provider, status, started_at, requests_used, fixtures_updated, error, detail")
      .order("started_at", { ascending: false })
      .limit(8),
    admin.from("external_refs").select("provider, entity_type"),
    admin.from("fixtures").select("id, kickoff_confirmed", { count: "exact" }),
    admin
      .from("seasons")
      .select("id, label, status, competitions:competition_id (name)")
      .order("starts_on", { ascending: false }),
  ]);

  const runs = runsResult.data ?? [];
  const refs = refsResult.data ?? [];
  const fixtures = fixturesResult.data ?? [];

  // Un passage « succès » peut quand même porter des avertissements — un
  // match resté bloqué à « scheduled » 24 h après son coup d'envoi n'empêche
  // pas la synchro de réussir techniquement, donc ne marque jamais `error`.
  // Sans cette lecture explicite, ces avertissements ne vivaient que dans
  // `sync_runs.detail`, jamais sous les yeux de personne.
  const latestLive = runs.find((r) => r.kind === "live");
  const latestWarnings: string[] = Array.isArray(
    (latestLive?.detail as { warnings?: unknown } | null)?.warnings,
  )
    ? ((latestLive!.detail as { warnings: unknown[] }).warnings.filter(
        (w): w is string => typeof w === "string",
      ))
    : [];

  const seasons: SeasonChoice[] = (seasonsResult.data ?? []).map((s) => {
    const competition = (Array.isArray(s.competitions) ? s.competitions[0] : s.competitions) as
      | { name?: string }
      | null;
    return {
      id: s.id as string,
      label: s.label as string,
      competition: competition?.name ?? "Compétition",
      isActive: s.status === "active",
    };
  });

  // Pouls du planificateur (voir /api/push/dispatch) : écrit à CHAQUE réveil
  // du Worker Cloudflare, sans condition — le seul signal qui dit « le
  // planificateur arrive bien jusqu'à CETTE appli », indépendamment de toute
  // synchro calendrier/direct (légitimement silencieuses des heures durant
  // hors saison de match). Sans ce signal, un mauvais APP_URL côté Worker
  // (incident du 15 novembre : plus d'un mois de silence total, personne ne
  // s'en est rendu compte) ne se voyait nulle part — ce bandeau existe pour
  // que ça ne se reproduise jamais sans alerte visible ici.
  const lastPing = setting<string | null>(settings, "ops.last_dispatch_ping", null);
  const pingMinutesAgo = lastPing ? minutesSince(lastPing) : null;
  // Le Worker se réveille toutes les 2 minutes : 10 minutes de marge absorbe
  // un redémarrage ou une latence Cloudflare sans fausse alerte.
  const plannerStale = pingMinutesAgo === null || pingMinutesAgo > 10;

  const aliases = setting<Record<string, string>>(settings, "sync.team_aliases", {});
  const aliasCount = Object.keys(aliases).length;
  const hasTheSportsDb = Boolean(process.env.THESPORTSDB_KEY);
  const hasHighlightly = Boolean(process.env.HIGHLIGHTLY_KEY);
  const hasApiSports = Boolean(process.env.APISPORTS_KEY);
  const hasSyncSecret = Boolean(process.env.SYNC_SECRET);

  const competitionRef = refs.find((r) => r.entity_type === "competition");
  const teamRefs = refs.filter((r) => r.entity_type === "team").length;
  const confirmed = fixtures.filter((f) => f.kickoff_confirmed).length;

  return (
    <div className="flex flex-col gap-3.5">
      <header className="flex flex-col gap-0.5">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-ink-muted">
          Administration
        </span>
        <h1 className="font-display text-[26px] leading-none text-ink">Synchronisation</h1>
      </header>

      {plannerStale && (
        <Card className="flex flex-col gap-2 border-l-[3px] border-l-wrong p-4">
          <Label>⛔️ Planificateur injoignable</Label>
          <p className="text-[13.5px] leading-relaxed text-ink">
            {lastPing
              ? `Aucun signal du planificateur Cloudflare depuis ${ago(lastPing)} — il devrait appeler cette appli toutes les 2 minutes.`
              : "Aucun signal du planificateur Cloudflare n'a jamais été reçu."}{" "}
            Vérifie <code className="font-mono text-[12px]">APP_URL</code> dans{" "}
            <code className="font-mono text-[12px]">worker/wrangler.toml</code> — c&apos;est
            exactement la panne du 15 novembre au 20 décembre : le Worker pointait sur une
            appli sans ses secrets, en silence, plus d&apos;un mois.
          </p>
        </Card>
      )}

      <Card className="flex flex-col gap-2 p-4">
        <Label>État</Label>
        <p
          className={`rounded-lg px-3 py-2 text-[13.5px] ${
            runs.length === 0 ? "bg-surface-sunk text-ink-muted" : "bg-winner-soft text-winner"
          }`}
        >
          {runs.length === 0
            ? "Aucune synchronisation n'a jamais tourné. Lance le calendrier pour voir si le fournisseur répond."
            : `Dernière synchronisation ${ago(runs[0].started_at as string)}, via ${runs[0].provider}.`}
        </p>
        <ul className="flex flex-col gap-1 text-[13px] text-ink-muted">
          <li>
            {competitionRef ? "✅" : "⬜️"} Compétition rattachée à{" "}
            <span className="font-mono text-[12px]">{competitionRef?.provider ?? "aucun fournisseur"}</span>.
          </li>
          <li className="mt-1.5 font-semibold text-ink">Chaîne de fournisseurs</li>
          <li>
            ✅ <span className="font-mono text-[12px]">TheSportsDB</span> (principal) —{" "}
            {hasTheSportsDb
              ? "clé dédiée présente. 30 req/min, pas de quota journalier."
              : "clé partagée « 123 » (gratuite, sans inscription). 30 req/min, partagés avec d’autres utilisateurs — une clé dédiée (THESPORTSDB_KEY) évite d’en dépendre."}
          </li>
          <li>
            {hasHighlightly ? "✅" : "⬜️"}{" "}
            <span className="font-mono text-[12px]">Highlightly</span> (second) —{" "}
            {hasHighlightly
              ? "clé présente. 100 req/jour."
              : "pas de clé HIGHLIGHTLY_KEY."}
          </li>
          <li>
            ✅ <span className="font-mono text-[12px]">ESPN</span> (troisième) — toujours
            disponible, pas de clé nécessaire.
          </li>
          <li>
            {hasApiSports ? "✅" : "⬜️"}{" "}
            <span className="font-mono text-[12px]">API-Sports</span> (dernier recours) —{" "}
            {hasApiSports
              ? "clé présente. Attention : l’offre gratuite ne dessert que les saisons 2022-2024."
              : "pas de clé APISPORTS_KEY."}
          </li>
          <li className="mt-1.5 font-semibold text-ink">Rapprochement</li>
          <li>
            {aliasCount > 0 ? "✅" : "⬜️"} {aliasCount} alias d&apos;équipe posé
            {aliasCount > 1 ? "s" : ""} — ils rattrapent les graphies inhabituelles.
          </li>
          <li>
            {teamRefs > 0 ? "✅" : "⬜️"} {teamRefs} équipe{teamRefs > 1 ? "s" : ""} déjà rapprochée
            {teamRefs > 1 ? "s" : ""} — écrites au premier passage, plus jamais devinées ensuite.
          </li>
          <li>
            {confirmed > 0 ? "✅" : "⬜️"} {confirmed} horaire{confirmed > 1 ? "s" : ""} confirmé
            {confirmed > 1 ? "s" : ""} sur {fixtures.length} match{fixtures.length > 1 ? "s" : ""} —
            seul un horaire confirmé fixe l&apos;heure de verrouillage.
          </li>
          <li className="mt-1.5 font-semibold text-ink">Planificateur</li>
          <li>
            {hasSyncSecret ? "✅" : "⬜️"} Secret{" "}
            <span className="font-mono text-[12px]">SYNC_SECRET</span>{" "}
            {hasSyncSecret
              ? "présent — le planificateur Cloudflare peut appeler l’application."
              : "absent — les boutons ci-dessous fonctionnent quand même, mais le planificateur automatique, non."}
          </li>
        </ul>
      </Card>

      {latestWarnings.length > 0 && (
        <Card className="flex flex-col gap-2 border-l-[3px] border-l-wrong p-4">
          <Label>⚠️ Alertes du dernier passage</Label>
          <ul className="flex flex-col gap-1.5">
            {latestWarnings.map((w, i) => (
              <li key={i} className="text-[13px] leading-snug text-ink">
                {w}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card className="flex flex-col gap-4 p-4">
        <div className="flex flex-col gap-1">
          <Label>Lancer une synchronisation</Label>
          <p className="text-[13px] leading-relaxed text-ink-faint">
            Le même code que le planificateur, déclenché à la main. Aucun score n&apos;est jamais
            écrit par un joueur : ces boutons interrogent le fournisseur, rapprochent les équipes,
            puis relancent le calcul des points.
          </p>
        </div>
        <SyncButtons seasons={seasons} />
      </Card>

      <Card className="flex flex-col gap-3 p-4">
        <div className="flex flex-col gap-1">
          <Label>Les derniers passages</Label>
          <p className="text-[13px] leading-relaxed text-ink-faint">
            Chaque tentative est journalisée, y compris celles qui échouent — c&apos;est là qu&apos;on
            lit ce qu&apos;un fournisseur a refusé de donner.
          </p>
        </div>

        {runs.length === 0 ? (
          <p className="rounded-lg bg-surface-sunk px-3 py-2.5 text-[13px] text-ink-muted">
            Rien pour l&apos;instant.
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {runs.map((r, i) => (
              <li
                key={`${r.started_at}-${i}`}
                className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 border-b border-line pb-1.5 text-[13px] last:border-none"
              >
                <span aria-hidden>{STATUS_LABELS[r.status as string] ?? "•"}</span>
                <span className="font-semibold text-ink">
                  {KIND_LABELS[r.kind as string] ?? r.kind}
                </span>
                <span className="font-mono text-[11.5px] text-ink-faint">{r.provider}</span>
                <span className="text-ink-muted">{ago(r.started_at as string)}</span>
                <span className="tabular font-mono text-[11.5px] text-ink-faint">
                  {r.fixtures_updated ?? 0} maj · {r.requests_used ?? 0} req
                </span>
                {r.error && (
                  <span className="w-full font-mono text-[11.5px] leading-snug text-wrong">
                    {r.error}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
