import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { z } from "zod";
import { Card, CompetitionLogo } from "@/components/ui";
import { LeagueSwitcher } from "@/components/league-switcher";
import { loadJourneyBoard, loadMissingPredictionsByFixture } from "@/lib/predictions/queries";
import { computeStandings, type PlayerRef } from "@/lib/standings/engine";
import type { ClubAvatar } from "@/lib/auth/avatars";
import { loadStandingsData } from "@/lib/standings/queries";
import { isInProgress } from "@/lib/standings/format";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveLeagueId } from "@/lib/leagues/queries.ts";
import { loadClubAvatars } from "@/lib/auth/avatar-policy";
import { listOpenQuestionsWithAnswer, listRevealedQuestions } from "@/lib/bonus/queries";
import { loadFixtureBreakdowns, type FixtureBreakdown } from "@/lib/predictions/breakdowns";
import {
  loadActivePowers,
  loadUsageCounts,
  loadRoundUsages,
  loadSpyReveal,
  loadPowerAdjustmentsByFixture,
  loadRoundPointsSummary,
} from "@/lib/powers/queries";
import type { PowerAdjustment } from "@/lib/powers/queries";
import { getPower } from "@/lib/powers/registry";
import { powerEffect, powerRules } from "@/lib/powers/credits";
import { buildQuotas, quotaResetAt, FALLBACK_MAX_USES } from "@/lib/powers/quota";
import { loadSettings, setting } from "@/lib/settings";
import { outcomeSideLabel, marginBucketSentence } from "@/lib/predictions/display";
import { PlayerAvatar } from "../_components/player-avatar";
import { NotificationPrompt } from "../_components/notification-prompt";
import { getViewer } from "@/lib/auth/session";
import { MatchCard } from "./_components/match-card";
import { MatchBreakdown } from "../resultats/_components/match-breakdown";
import { PredictionsBoard } from "./_components/predictions-board";
import { BonusBanner } from "./_components/bonus-banner";
import { PowerBanner } from "./_components/power-banner";
import { PowerDigestBanner } from "./_components/power-digest-banner";
import { RoundPointsSummary } from "./_components/round-points-summary";
import { buildPowerDigest } from "@/lib/powers/digest";
import { loadRoundRevealTime, loadRoundFirstLockTime } from "@/lib/powers/round-lock";
import { isPowerPublic } from "@/lib/powers/visibility";
import { isLockedAt } from "@/lib/predictions/lock";
import { loadDuelBattle } from "@/lib/powers/battle-queries";
import { RoundNav } from "./_components/round-nav";
import { RoundBanner } from "../_components/round-banner";
import { RoundSection } from "./_components/round-section";
import { CelebrationOverlay } from "./_components/celebration-overlay";
import { Countdown } from "./_components/countdown";
import type { JourneyFixture } from "@/lib/predictions/types";
import type { ExactAttempt } from "@/lib/predictions/exact-score";
import type { Ruleset } from "@/lib/types";

export const metadata: Metadata = { title: "Mes pronos" };
export const dynamic = "force-dynamic";

const params = z.object({
  j: z.coerce.number().int().min(1).max(30).optional(),
  league: z.string().uuid().optional(),
});

export default async function JourneePage({
  searchParams,
}: {
  searchParams: Promise<{ j?: string; league?: string }>;
}) {
  const viewer = await getViewer();
  if (!viewer) redirect("/connexion");

  const sb = await createClient();
  const { j, league: requested } = params.catch({}).parse(await searchParams);
  const resolved = await resolveLeagueId(sb, viewer.id, requested);
  if (!resolved) redirect("/accueil");
  const { leagueId, leagues: myLeagues } = resolved;

  // Le tableau de la journée et les logos des clubs ne dépendent pas l'un de
  // l'autre : ils partent ensemble plutôt qu'à la file.
  const admin = createAdminClient();
  const [board, clubs] = await Promise.all([
    loadJourneyBoard({ userId: viewer.id, roundNumber: j, leagueId }),
    loadClubAvatars(sb),
  ]);

  // La vue « toute la saison » (bandeaux, journée mise en évidence) est un
  // chantier Top 14 uniquement pour le moment : la Pro D2 garde l'écran
  // d'une journée à la fois, à l'identique.
  const isTop14 = myLeagues.find((l) => l.leagueId === leagueId)?.competitionCode === "top14";

  const ligueOptions = myLeagues.map((l) => ({
    value: l.leagueId,
    label: l.leagueName,
    href: `/journee?league=${l.leagueId}`,
  }));

  if (!board) {
    return (
      <div className="flex flex-col gap-3.5">
        <LeagueSwitcher options={ligueOptions} current={leagueId} />
        <Card className="p-8 text-center">
          <p className="text-ink-muted">Rien à afficher pour cette ligue pour l&apos;instant.</p>
        </Card>
      </div>
    );
  }

  const seasonId = board.seasonId;
  const currentRoundId = board.round.id;

  const [
    allBonusItems,
    revealedQuestions,
    activePowers,
    roundUsages,
    standingsData,
    appSettings,
    powerAdjustments,
    roundRevealAt,
  ] =
    await Promise.all([
      listOpenQuestionsWithAnswer(admin, seasonId, viewer.id),
      listRevealedQuestions(admin, seasonId, viewer.id, { roundId: currentRoundId }),
      loadActivePowers(admin),
      loadRoundUsages(admin, currentRoundId),
      // Les membres de CETTE ligue, pas tous les profils actifs de l'appli
      // (sinon un joueur d'une autre ligue apparaîtrait comme cible) — et leur
      // vrai classement, pas un ordre arbitraire : le Duel n'a de sens que
      // contre un adversaire réellement mieux classé (cf. règle du pouvoir).
      loadStandingsData(
        sb,
        { id: seasonId, label: "", competitionName: board.competitionName, competitionLogoUrl: board.competitionLogoUrl },
        leagueId,
      ),
      loadSettings(admin),
      loadPowerAdjustmentsByFixture(admin, viewer.id, seasonId),
      // Révélé une fois la journée verrouillée (son PREMIER match, désormais
      // identique au dernier, cf. `computeRoundLocksAt`) — nécessaire ici
      // AVANT `myUsages` : voir le correctif juste en dessous.
      loadRoundRevealTime(admin, currentRoundId),
    ]);

  const vapidKey = setting<string>(appSettings, "push_notifications.vapid_public_key", "");

  const bonusItems = allBonusItems.filter(
    (b) => !b.question.roundId || b.question.roundId === currentRoundId,
  );

  // La cible d'un pouvoir (Pierre, visé par le Duel de Hugo) doit pouvoir le
  // voir dans son propre bandeau — mais pas avant que la journée ait
  // verrouillé (`roundRevealAt`), sinon elle apprend qu'elle est visée
  // pendant qu'elle pronostique encore, exactement ce que le Fil et la
  // notification différée (`power-sweep.ts`) lui interdisent déjà par
  // ailleurs (rapport de l'hôte, 20 décembre : un Duel vu par sa cible 5
  // minutes après sa déclaration). L'auteur, lui, voit toujours sa propre
  // déclaration tout de suite — rien à cacher à soi-même.
  //
  // L'Espion reste réservé à son auteur quoi qu'il arrive (c'est tout
  // l'intérêt du secret), même après verrouillage.
  //
  // Un joueur peut désormais avoir PLUSIEURS usages actifs à la fois sur la
  // même journée (plus de plafond "un seul pouvoir actif par journée", voir
  // `declarePower`) : `find` (singulier) devient `filter` (pluriel), même
  // logique de visibilité initiateur/cible, appliquée à chaque usage.
  const roundIsPublic = isPowerPublic(roundRevealAt);
  const myUsages = roundUsages.filter(
    (u) =>
      (u.state === "declared" || u.state === "accepted") &&
      (u.initiatorId === viewer.id ||
        (u.targetId === viewer.id && u.powerCode !== "spy" && roundIsPublic)),
  );
  const roleOf = (u: (typeof myUsages)[number]): "initiator" | "target" =>
    u.targetId === viewer.id && u.initiatorId !== viewer.id ? "target" : "initiator";

  // Classement général en direct : c'est celui que le joueur voit sur
  // /classement, donc celui contre lequel "mieux classé" doit se vérifier.
  const standingsRows = computeStandings(standingsData, { kind: "overall", scope: "live" }).rows;
  const displayNameById = new Map(standingsRows.map((r) => [r.player.userId, r.player.displayName]));
  // Les surnoms de la ligue : deux joueurs s'appellent Hugo, seul le surnom
  // les distingue.
  const namesById = Object.fromEntries(
    standingsData.players.map((p) => [p.userId, p.displayName]),
  );

  // Le détail « qui avait parié quoi » des matchs déjà terminés, toutes
  // journées confondues : chargé en une passe, replié à l'écran.
  const finishedFixtures = [
    // `seasonRounds` couvre toute la saison, `fixtures` la journée courante :
    // l'écran affiche l'un ou l'autre selon le cas, on dédoublonne donc.
    ...new Map(
      [...board.seasonRounds.flatMap((sr) => sr.fixtures), ...board.fixtures]
        .filter((f) => f.fixture.status === "finished" || f.fixture.status === "official")
        .map((f) => [f.fixture.id, f] as const),
    ).values(),
  ];
  const fallbackMax = setting<number>(
    appSettings,
    "powers.max_uses_per_player",
    FALLBACK_MAX_USES,
  );

  // Le détail des matchs, le quota restant et le résumé de points du viewer
  // sur la journée courante : trois lectures indépendantes, menées de front.
  const openFixtures = board.fixtures.filter((f) => !f.isLocked);

  const [breakdowns, usageCounts, roundPointsSummary, missingByFixture] = await Promise.all([
    loadFixtureBreakdowns(
      admin,
      finishedFixtures.map((f) => ({
        id: f.fixture.id,
        homeShortName: f.fixture.homeTeam.shortName,
        awayShortName: f.fixture.awayTeam.shortName,
      })),
      new Map(standingsData.players.map((p) => [p.userId, p.displayName])),
    ),
    loadUsageCounts(admin, viewer.id, seasonId, quotaResetAt(appSettings)),
    loadRoundPointsSummary(admin, viewer.id, currentRoundId),
    loadMissingPredictionsByFixture(
      admin,
      leagueId,
      openFixtures.map((f) => ({
        id: f.fixture.id,
        homeShortName: f.fixture.homeTeam.shortName,
        awayShortName: f.fixture.awayTeam.shortName,
      })),
    ),
  ]);
  const quotas = buildQuotas(activePowers, usageCounts, fallbackMax);
  const quotaByPowerId = new Map(quotas.map((q) => [q.powerId, q]));

  const powerOptions = activePowers.map((p) => {
    const pk = getPower(p.code);
    return {
      id: p.id,
      code: p.code,
      name: p.name,
      emoji: p.emoji,
      needsTarget: pk?.needsTarget ?? false,
      needsFixture: pk?.needsFixture ?? false,
      // Piloté depuis `powers.config.target_rule` (rien en dur ici) : décide
      // si l'écran doit restreindre les cibles proposées à des joueurs mieux
      // classés — aujourd'hui vrai pour aucun pouvoir actif, mais reste
      // modifiable depuis l'espace admin sans redéploiement.
      targetRule: (p.config.target_rule as string | undefined) ?? null,
      used: quotaByPowerId.get(p.id)?.used ?? 0,
      max: quotaByPowerId.get(p.id)?.max ?? fallbackMax,
      remaining: quotaByPowerId.get(p.id)?.remaining ?? fallbackMax,
      description: p.description,
      effect: powerEffect(p),
      rules: powerRules(p),
    };
  });

  const fixtureOptions = board.fixtures.map((f) => ({
    id: f.fixture.id,
    label: `${f.fixture.homeTeam.shortName} - ${f.fixture.awayTeam.shortName}`,
  }));

  // Le viewer reste dans la liste (pas filtré ici) : `PowerBanner` a besoin
  // de sa propre position pour savoir qui est "mieux classé" pour le Duel —
  // il exclut lui-même le joueur courant des cibles proposées.
  const playerOptions = standingsRows.map((r) => ({
    userId: r.player.userId,
    displayName: r.player.displayName,
    position: r.position,
  }));

  // « Ce qui s'est passé sur cette journée » : un résumé graphique de chaque
  // pouvoir déclaré sur CETTE journée, pour tous les joueurs — mêmes données
  // que `roundUsages` (symétrie initiateur/cible ci-dessus) et mêmes règles de
  // visibilité que le Fil (`buildPowerDigest` ≡ `isPowerPublic`), jamais un
  // second chemin de lecture.
  const powersById = new Map(
    activePowers.map((p) => [p.id, { emoji: p.emoji, name: p.name, effect: powerEffect(p) }]),
  );
  const playersById = new Map(standingsData.players.map((p) => [p.userId, p]));
  const fixturesById = new Map(
    board.fixtures.map((f) => [
      f.fixture.id,
      {
        kickoffAt: f.fixture.kickoffAt,
        label: `${f.fixture.homeTeam.shortName} - ${f.fixture.awayTeam.shortName}`,
      },
    ]),
  );
  // `roundRevealAt` est déjà chargé plus haut (nécessaire avant `myUsages`).
  // Au-delà du premier verrouillage de la journée, plus aucune annulation :
  // c'est le même instant où `declarePower` refuse toute nouvelle déclaration
  // (cf. `actions.ts`).
  const roundFirstLockAt = await loadRoundFirstLockTime(admin, currentRoundId);
  const canCancelPowers = !roundFirstLockAt || !isLockedAt(roundFirstLockAt);
  const digestItemsWithoutScore = buildPowerDigest({
    usages: roundUsages,
    powersById,
    playersById,
    fixturesById,
    roundRevealAt,
  });

  // Hugo a demandé que le score d'un Duel encore en cours apparaisse en
  // direct, pas seulement derrière un clic : "pour que chacun puisse savoir
  // qui va gagner... adapter sa stratégie". Un Duel RÉSOLU n'a plus de score
  // "en direct" à montrer (son issue est déjà racontée par le Fil) — on ne
  // calcule donc que pour les Duels encore `declared`/`accepted`, et jamais
  // plus d'un ou deux par journée pour une ligue à 6 joueurs.
  const activeDuelUsages = roundUsages.filter(
    (u) => u.powerCode === "duel" && (u.state === "declared" || u.state === "accepted") && u.targetId,
  );
  const duelBattles = await Promise.all(
    activeDuelUsages.map((u) =>
      loadDuelBattle(admin, seasonId, currentRoundId, u.initiatorId, u.targetId as string),
    ),
  );
  const battleByUsageId = new Map(activeDuelUsages.map((u, i) => [u.id, duelBattles[i]]));
  const digestItems = digestItemsWithoutScore.map((item) => {
    const battle = battleByUsageId.get(item.usageId);
    if (!battle) return item;
    return {
      ...item,
      liveDuel: {
        initiatorPoints: battle.initiatorPoints,
        targetPoints: battle.targetPoints,
        remainingFixtures: battle.remainingFixtures,
        tie: battle.tie,
        leaderId: battle.leaderId,
      },
    };
  });

  // L'Espion révèle le pronostic — même encore provisoire — de sa cible dès
  // l'instant où il est acheté, et jusqu'au verrouillage du match (où tout le
  // monde le voit de toute façon gratuitement) : c'est tout l'intérêt du
  // pouvoir (cahier des charges §32). Le lire à chaque rendu de la page
  // (force-dynamic) suffit à le garder "en direct" tant que la cible peut
  // encore changer d'avis.
  // Un joueur n'a en pratique jamais plus d'un Espion actif à la fois (c'est
  // `needsTarget` et pas vraiment ré-utilisable dans l'instant), mais rien
  // ici ne suppose ça en dur : on cherche l'usage Espion actif, quel que soit
  // son rang dans `myUsages`.
  const mySpyUsage = myUsages.find((u) => u.powerCode === "spy" && u.initiatorId === viewer.id);
  let spyReveal:
    | {
        hasAnswered: boolean;
        outcomeLabel: string | null;
        exactScoreLabel: string | null;
        marginLabel: string | null;
      }
    | null = null;
  if (mySpyUsage?.targetId && mySpyUsage.snapshotBefore.fixtureId) {
    const targetFixture = board.fixtures.find(
      (f) => f.fixture.id === mySpyUsage.snapshotBefore.fixtureId,
    );
    if (targetFixture) {
      const reveal = await loadSpyReveal(
        admin,
        mySpyUsage.targetId,
        mySpyUsage.snapshotBefore.fixtureId as string,
      );
      const hasExactScore = reveal.exactHomeScore !== null && reveal.exactAwayScore !== null;
      const bucket =
        !hasExactScore && reveal.marginBucketId
          ? board.ruleset.buckets.find((b) => b.id === reveal.marginBucketId)
          : undefined;
      spyReveal = {
        hasAnswered: reveal.hasAnswered,
        outcomeLabel: reveal.outcome
          ? outcomeSideLabel(
              reveal.outcome,
              targetFixture.fixture.homeTeam.shortName,
              targetFixture.fixture.awayTeam.shortName,
            )
          : null,
        exactScoreLabel: hasExactScore
          ? `${reveal.exactHomeScore} - ${reveal.exactAwayScore}`
          : null,
        marginLabel: bucket ? marginBucketSentence(bucket) : null,
      };
    }
  }

  // Un entrée par usage actif, chacune avec son propre rôle correctement
  // calculé — plus un seul usage "singleton" qui écrasait tous les autres.
  const activeUsageData = myUsages.map((usage) => {
    const role = roleOf(usage);
    return {
      id: usage.id,
      powerCode: usage.powerCode,
      powerEmoji: activePowers.find((p) => p.id === usage.powerId)?.emoji ?? "⚡",
      powerName: activePowers.find((p) => p.id === usage.powerId)?.name ?? usage.powerCode,
      role,
      // Annulable seulement par son auteur, tant que ce n'est pas déjà
      // accepté/résolu, et tant que le premier match de la journée n'a pas
      // commencé (cf. `cancelPowerUsage`, même règle vérifiée côté serveur).
      canCancel: role === "initiator" && usage.state === "declared" && canCancelPowers,
      // La cible si je suis l'auteur, l'auteur si je suis la cible.
      otherName:
        role === "initiator"
          ? usage.targetId
            ? displayNameById.get(usage.targetId) ?? null
            : null
          : displayNameById.get(usage.initiatorId) ?? null,
      fixtureName: usage.snapshotBefore.fixtureId
        ? fixtureOptions.find((f) => f.id === usage.snapshotBefore.fixtureId)?.label ?? null
        : null,
      // Le rang figé n'a de sens que pour l'auteur — il compte SES utilisations.
      useIndex:
        role === "initiator" && typeof usage.snapshotBefore.useIndex === "number"
          ? usage.snapshotBefore.useIndex
          : null,
      maxUses:
        role === "initiator" && typeof usage.snapshotBefore.maxUses === "number"
          ? usage.snapshotBefore.maxUses
          : null,
      spyReveal: role === "initiator" && usage.id === mySpyUsage?.id ? spyReveal : null,
    };
  });

  return (
    <div className="flex flex-col gap-3.5">
      {isTop14 && <CelebrationOverlay leagueId={leagueId} />}

      <LeagueSwitcher options={ligueOptions} current={leagueId} />

      <PowerDigestBanner roundId={currentRoundId} items={digestItems} />
      <RoundPointsSummary summary={roundPointsSummary} />

      <header className="flex items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <span className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-ink-muted">
            <CompetitionLogo name={board.competitionName} logoUrl={board.competitionLogoUrl} size={16} />
            {board.round.name} · {board.competitionName}
          </span>
          <h1 className="font-display text-[32px] leading-none text-ink">
            Salut {viewer.firstName} 👋
          </h1>
          <Link
            href={`/regles?league=${board.leagueId}`}
            className="mt-0.5 w-fit text-[12.5px] font-semibold text-clay underline"
          >
            Comment on joue ?
          </Link>
        </div>
        <Link href="/profil">
          <PlayerAvatar
            player={{
              userId: viewer.id,
              firstName: viewer.firstName,
              displayName: viewer.displayName,
              avatarKind: viewer.avatarKind,
              avatarValue: viewer.avatarValue,
            }}
            clubs={clubs}
            size={48}
          />
        </Link>
      </header>

      <RoundNav
        rounds={board.allRounds}
        currentNumber={board.round.number}
        leagueId={board.leagueId}
        mode={isTop14 ? "anchor" : "reload"}
      />

      {board.nextLockAt && (
        <div className="flex flex-wrap gap-2">
          <Countdown targetIso={board.nextLockAt} />
        </div>
      )}

      {vapidKey && <NotificationPrompt vapidPublicKey={vapidKey} />}

      <BonusBanner
        items={bonusItems}
        revealed={revealedQuestions}
        namesById={namesById}
        viewerId={viewer.id}
        leagueId={board.leagueId}
      />

      <PowerBanner
        powers={powerOptions}
        roundId={currentRoundId}
        fixtures={fixtureOptions}
        players={playerOptions}
        activeUsages={activeUsageData}
        viewerId={viewer.id}
      />

      {isTop14 ? (
        <div className="flex flex-col gap-3">
          {board.seasonRounds.map((sr) => (
            <RoundSection
              key={sr.round.id}
              id={`round-${sr.round.id}`}
              defaultOpen={sr.isCurrent}
              banner={<RoundBanner seasonRound={sr} timeZone={board.timeZone} />}
            >
              <RoundFixturesBlock
                fixtures={sr.fixtures}
                ruleset={board.ruleset}
                timeZone={board.timeZone}
                roundId={sr.round.id}
                seasonId={seasonId}
                otherAttempts={board.allAttempts.filter((a) => a.roundId !== sr.round.id)}
                powerAdjustments={powerAdjustments}
                breakdowns={breakdowns}
                viewerId={viewer.id}
                playersById={playersById}
                clubs={clubs}
              />
            </RoundSection>
          ))}
        </div>
      ) : board.fixtures.length === 0 ? (
        <Card className="p-8 text-center">
          <p className="text-ink-muted">Aucun match sur cette journée.</p>
        </Card>
      ) : (
        <RoundFixturesBlock
          fixtures={board.fixtures}
          ruleset={board.ruleset}
          timeZone={board.timeZone}
          roundId={currentRoundId}
          seasonId={seasonId}
          otherAttempts={board.otherAttempts}
          powerAdjustments={powerAdjustments}
          breakdowns={breakdowns}
          viewerId={viewer.id}
          playersById={playersById}
          clubs={clubs}
        />
      )}

      {board.remainingToPlay > 0 && (
        <a
          href={`#fixture-${board.fixtures.find((f) => !f.isLocked && !f.draft)?.fixture.id ?? board.fixtures[0].fixture.id}`}
          className="sticky bottom-24 mt-1 rounded-full bg-clay px-5 py-4 text-center text-[16px] font-bold text-surface shadow-[var(--shadow-lift)]"
        >
          Faire mes pronos · {board.remainingToPlay} restant{board.remainingToPlay > 1 ? "s" : ""}
        </a>
      )}

      {board.participation.length > 1 && (
        <Card className="p-4">
          <h2 className="mb-2 font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-muted">
            Qui n&apos;a pas encore parié
          </h2>
          {missingByFixture.length > 0 ? (
            <ul className="flex flex-col gap-1.5">
              {missingByFixture.map((f) => (
                <li key={f.fixtureId} className="text-[13px] text-ink-muted">
                  <span className="font-semibold text-ink">{f.label}</span> ·{" "}
                  {f.missing.map((m) => m.firstName).join(", ")}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-ink-faint">Tout le monde a joué.</p>
          )}
        </Card>
      )}
    </div>
  );
}

/**
 * Les matchs d'une journée, répartis à jouer / verrouillés / en cours /
 * terminés — exactement la logique qu'avait « Ma journée » pour sa seule
 * journée courante, réutilisée telle quelle pour chaque journée affichée.
 */
function RoundFixturesBlock({
  fixtures,
  ruleset,
  timeZone,
  roundId,
  seasonId,
  otherAttempts,
  powerAdjustments,
  breakdowns,
  viewerId,
  playersById,
  clubs,
}: {
  fixtures: JourneyFixture[];
  ruleset: Ruleset;
  timeZone: string;
  roundId: string;
  seasonId: string;
  otherAttempts: ExactAttempt[];
  powerAdjustments: Map<string, PowerAdjustment>;
  /** Le détail du groupe, par match terminé. */
  breakdowns: Map<string, FixtureBreakdown>;
  viewerId: string;
  /** Pour l'avatar de chaque joueur dans le détail d'un match terminé. */
  playersById: ReadonlyMap<string, PlayerRef>;
  clubs: readonly ClubAvatar[];
}) {
  const toPlay = fixtures.filter(
    (f) => !f.isLocked && f.fixture.status !== "finished" && f.fixture.status !== "official",
  );
  const live = fixtures.filter((f) => isInProgress(f.fixture.status));
  const done = fixtures.filter(
    (f) => f.fixture.status === "finished" || f.fixture.status === "official",
  );
  const locked = fixtures.filter(
    (f) => f.isLocked && !isInProgress(f.fixture.status) && f.fixture.status !== "finished" && f.fixture.status !== "official",
  );

  if (fixtures.length === 0) {
    return <p className="px-1 text-[13.5px] text-ink-faint">Aucun match sur cette journée.</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      {toPlay.length > 0 && (
        <MatchSection title="À jouer" count={toPlay.length}>
          <PredictionsBoard
            fixtures={toPlay}
            ruleset={ruleset}
            timeZone={timeZone}
            roundId={roundId}
            seasonId={seasonId}
            otherAttempts={otherAttempts}
          />
        </MatchSection>
      )}

      {locked.length > 0 && (
        <MatchSection title="Verrouillés" count={locked.length}>
          {locked.map((item) => (
            <MatchCard key={item.fixture.id} item={item} ruleset={ruleset} timeZone={timeZone} />
          ))}
        </MatchSection>
      )}

      {live.length > 0 && (
        <MatchSection title="En cours" count={live.length}>
          {live.map((item) => (
            <MatchCard key={item.fixture.id} item={item} ruleset={ruleset} timeZone={timeZone} />
          ))}
        </MatchSection>
      )}

      {done.length > 0 && (
        <MatchSection title="Terminés" count={done.length}>
          {done.map((item) => {
            const breakdown = breakdowns.get(item.fixture.id);
            return (
              <div key={item.fixture.id}>
                <MatchCard
                  item={item}
                  ruleset={ruleset}
                  timeZone={timeZone}
                  powerAdjustment={powerAdjustments.get(item.fixture.id)}
                />
                {breakdown && (
                  <MatchBreakdown
                    breakdown={breakdown}
                    viewerId={viewerId}
                    playersById={playersById}
                    clubs={clubs}
                  />
                )}
              </div>
            );
          })}
        </MatchSection>
      )}
    </div>
  );
}

function MatchSection({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-muted">
          {title}
        </h2>
        <span className="rounded-full bg-surface-sunk px-2 py-0.5 text-[10px] font-bold text-ink-faint">
          {count}
        </span>
      </div>
      <ul className="flex flex-col gap-2.5">
        {Array.isArray(children)
          ? children.map((child, i) => <li key={i}>{child}</li>)
          : <li>{children}</li>
        }
      </ul>
    </section>
  );
}
