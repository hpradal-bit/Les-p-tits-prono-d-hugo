"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireAdmin } from "@/lib/admin/auth";
import { logAdminAction } from "@/lib/admin/log";
import { loadStandingsData } from "@/lib/standings/queries";
import { computeStandings } from "@/lib/standings/engine";
import { resolveLeagueForSeason } from "@/lib/leagues/queries.ts";
import { getPower, requirePower } from "./registry.ts";
import { powerEffect } from "./credits.ts";
import {
  loadActivePowers,
  loadUsageCounts,
  loadRoundUsages,
  hasUsedPowerOnFixture,
  hasActivePowerAgainstTarget,
} from "./queries.ts";
import { applyResolution } from "./resolve.ts";
import { buildQuotas, quotaRefusal, FALLBACK_MAX_USES, quotaResetAt, QUOTA_RESET_KEY } from "./quota.ts";
import { loadSettings, setting } from "@/lib/settings";
import { isLockedAt } from "@/lib/predictions/lock";
import { loadRoundFirstLockTime } from "./round-lock.ts";
import type { AdminActionState } from "@/lib/admin/types";

const declareSchema = z.object({
  powerCode: z.string().min(1),
  roundId: z.string().uuid(),
  targetId: z.string().uuid().nullable().optional(),
  fixtureId: z.string().uuid().nullable().optional(),
});

export async function declarePower(
  input: unknown,
): Promise<{ ok: boolean; message: string }> {
  const parsed = declareSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Données invalides." };

  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return { ok: false, message: "Session expirée." };

  const admin = createAdminClient();

  const powers = await loadActivePowers(admin);
  const power = powers.find((p) => p.code === parsed.data.powerCode);
  if (!power) return { ok: false, message: "Ce pouvoir n'est pas actif." };

  const pk = requirePower(power.code);

  const { data: round } = await admin
    .from("rounds")
    .select("id, status, season_id")
    .eq("id", parsed.data.roundId)
    .single();
  if (!round) return { ok: false, message: "Journée introuvable." };
  if (round.status === "settled") return { ok: false, message: "Cette journée est clôturée." };
  // La saison vient de la journée elle-même, jamais « la » saison courante :
  // plusieurs compétitions peuvent vivre en même temps (règle n° 5).
  const seasonId = round.season_id as string;

  // Règle demandée par l'hôte : TOUS les super-pouvoirs doivent être posés
  // avant le verrouillage du PREMIER match de la journée — jamais après,
  // même pour un pouvoir visant un match qui, lui, n'a pas encore commencé
  // (ex. un Oracle sur le match du dimanche soir, posé le dimanche après-midi
  // une fois tous les matchs du samedi déjà verrouillés). S'applique aussi
  // au Duel, qui ne vise aucun match précis et n'avait jusqu'ici aucune
  // limite de temps propre au-delà du statut de la journée.
  const firstLockAt = await loadRoundFirstLockTime(admin, parsed.data.roundId);
  if (firstLockAt && isLockedAt(firstLockAt)) {
    return {
      ok: false,
      message: "Les super-pouvoirs doivent être posés avant le premier match de la journée.",
    };
  }

  // Plus de plafond "un seul pouvoir actif par journée" : un joueur peut
  // activer autant de pouvoirs DIFFÉRENTS qu'il veut sur la même journée (et
  // même le même pouvoir plusieurs fois, par ex. Oracle sur deux matchs
  // différents — jamais deux fois sur le MÊME match, cf. plus bas), tant
  // qu'il respecte le quota propre à CHAQUE pouvoir (3 crédits par pouvoir et
  // par saison, vérifié juste après via `loadUsageCounts` / `buildQuotas` /
  // `quotaRefusal`). Demande explicite de l'hôte : Hugo était bloqué pour
  // tenter un second pouvoir contre le Duel de Pierre alors qu'il avait
  // encore du crédit sur un autre pouvoir. L'ancien index unique en base
  // (migration 0038) est retiré dans la même série (migration 0066) ; une
  // règle plus stricte "un même pouvoir, une fois par journée" a été
  // essayée puis retirée le jour même (migrations 0068/0069, trop large —
  // l'hôte voulait seulement bloquer la répétition sur un même match).

  const settings = await loadSettings(admin);
  const fallbackMax = setting<number>(settings, "powers.max_uses_per_player", FALLBACK_MAX_USES);

  // Quota par pouvoir : plus de bourse commune, chaque pouvoir a son compteur.
  const counts = await loadUsageCounts(admin, user.id, seasonId, quotaResetAt(settings));
  const quotas = buildQuotas(powers, counts, fallbackMax);
  const quota = quotas.find((q) => q.powerId === power.id);
  const refusal = quotaRefusal(quota, power.name);
  if (refusal) return { ok: false, message: refusal };

  // Un pouvoir ciblant un match ne peut plus être déclaré une fois ce match
  // verrouillé (ou déjà terminé) : au-delà, ce serait parier après coup — le
  // contraire d'un pronostic. Cf. rapport d'audit §14.
  let fixtureLocked: boolean | undefined;
  if (pk.needsFixture && parsed.data.fixtureId) {
    const { data: fixture } = await admin
      .from("fixtures")
      .select("locks_at, status")
      .eq("id", parsed.data.fixtureId)
      .single();
    if (!fixture) return { ok: false, message: "Match introuvable." };
    fixtureLocked =
      isLockedAt(fixture.locks_at as string) ||
      (fixture.status as string) !== "scheduled";
    if (fixtureLocked) {
      return { ok: false, message: "Ce match est déjà verrouillé ou terminé." };
    }

    // Même pouvoir, plusieurs fois sur la même journée : autorisé (ex. deux
    // Oracle le même week-end) — mais jamais deux fois SUR LE MÊME MATCH.
    // Demande de l'hôte, précisée après une première règle plus large (« une
    // fois par journée », migrations 0068/0069) qui bloquait trop.
    const alreadyOnThisFixture = await hasUsedPowerOnFixture(
      admin,
      user.id,
      power.id,
      parsed.data.fixtureId,
    );
    if (alreadyOnThisFixture) {
      return { ok: false, message: `Tu as déjà joué ${power.name} sur ce match.` };
    }
  }

  if (pk.needsTarget || pk.needsFixture) {
    let standings: { userId: string; position: number }[] = [];
    if (pk.needsTarget) {
      // Le classement général en direct de la ligue à laquelle appartient
      // cette journée — le même que celui affiché sur /classement, et
      // restreint aux membres de cette ligue (pas tous les profils actifs de
      // l'appli, sinon un joueur d'une autre ligue pourrait être visé).
      // Avant ce correctif, ce calcul sommait les points de TOUS les joueurs
      // actifs sur TOUTE l'histoire de l'application, toutes saisons et
      // compétitions confondues — un classement sans rapport avec le vrai,
      // qui pouvait laisser le joueur "premier" à tort et donc sans aucune
      // cible éligible pour le Duel.
      const leagueId = await resolveLeagueForSeason(sb, seasonId);
      if (leagueId) {
        const standingsData = await loadStandingsData(
          sb,
          { id: seasonId, label: "", competitionName: "", competitionLogoUrl: null },
          leagueId,
        );
        standings = computeStandings(standingsData, { kind: "overall", scope: "live" }).rows.map(
          (r) => ({ userId: r.player.userId, position: r.position }),
        );
      }
    }

    const validation = pk.validateDeclaration({
      initiatorId: user.id,
      targetId: parsed.data.targetId ?? null,
      fixtureId: parsed.data.fixtureId ?? null,
      fixtureLocked,
      power,
      standings,
    });
    if (!validation.valid) return { ok: false, message: validation.error ?? "Déclaration invalide." };
  }

  // Un même joueur ne peut pas se retrouver avec deux Duels contre lui,
  // quels que soient leurs auteurs — demande de l'hôte le 26 décembre. Le
  // premier posé l'emporte : le second est refusé avec un message explicite
  // plutôt qu'accepté en plus.
  if (parsed.data.targetId && power.code === "duel") {
    const targetAlreadyDueled = await hasActivePowerAgainstTarget(
      admin,
      power.id,
      parsed.data.targetId,
      { roundId: parsed.data.roundId },
    );
    if (targetAlreadyDueled) {
      return {
        ok: false,
        message: `Impossible : ce joueur a déjà un ${power.name} contre lui.`,
      };
    }
  }

  // Le Sabotage, lui, n'a de limite que pour protéger une cible déjà
  // engagée dans un Duel — la règle a changé deux fois le même jour, celle-
  // ci est la version retenue. Une cible SANS Duel contre elle peut être
  // sabotée sans aucune limite, même deux fois sur le même match par deux
  // joueurs différents : rien ne la met en danger plus qu'un Sabotage à la
  // fois ne saurait déjà le faire. Une cible AVEC un Duel actif contre elle
  // joue tout son total de points de la journée : elle ne peut alors
  // recevoir qu'UN SEUL Sabotage, tous matchs confondus, pour toute la
  // journée — pas plus, pour ne pas cumuler les pertes contre quelqu'un
  // déjà à risque ailleurs.
  if (parsed.data.targetId && power.code === "sabotage") {
    const duelPowerId = powers.find((p) => p.code === "duel")?.id;
    const targetAlreadyDueled =
      duelPowerId !== undefined &&
      (await hasActivePowerAgainstTarget(admin, duelPowerId, parsed.data.targetId, {
        roundId: parsed.data.roundId,
      }));

    if (targetAlreadyDueled) {
      const targetAlreadySabotagedThisRound = await hasActivePowerAgainstTarget(
        admin,
        power.id,
        parsed.data.targetId,
        { roundId: parsed.data.roundId },
      );
      if (targetAlreadySabotagedThisRound) {
        return {
          ok: false,
          message:
            "Impossible : ce joueur a un Duel actif contre lui, il ne peut recevoir qu'un seul Sabotage par journée.",
        };
      }
    }
  }

  // Le rang d'utilisation est figé dans le snapshot : relever le plafond plus
  // tard ne doit pas réécrire l'histoire d'une utilisation passée.
  const snapshotBefore: Record<string, unknown> = {
    useIndex: (quota?.used ?? 0) + 1,
    maxUses: quota?.max ?? fallbackMax,
  };
  if (parsed.data.fixtureId) snapshotBefore.fixtureId = parsed.data.fixtureId;
  if (parsed.data.targetId) snapshotBefore.targetId = parsed.data.targetId;

  // L'événement du Fil est créé D'ABORD : son id voyage avec la ligne
  // `power_usages` (`event_id`, migration 0071) pour qu'une annulation
  // ultérieure (`cancelPowerUsage`) puisse retirer exactement ce post, sans
  // deviner lequel parmi d'éventuelles autres déclarations du même pouvoir
  // contre la même cible.
  const effect = powerEffect(power);
  const { data: insertedEvent } = await admin
    .from("events")
    .insert({
      kind: "power_declared",
      season_id: seasonId,
      round_id: parsed.data.roundId,
      actor_id: user.id,
      target_id: parsed.data.targetId ?? null,
      payload: {
        power_code: power.code,
        power_emoji: power.emoji,
        power_name: power.name,
        ...(effect ? { power_effect: effect } : {}),
        use_index: (quota?.used ?? 0) + 1,
        max_uses: quota?.max ?? fallbackMax,
        // Le match visé voyage avec l'événement : c'est lui qui décide du moment
        // où le fil a le droit de raconter ce pouvoir (cf. `visibility.ts`).
        fixture_id: parsed.data.fixtureId ?? null,
      },
    })
    .select("id")
    .single();

  // La ligne elle-même porte tout ce qu'il faut pour la notification
  // différée à la cible (qui, quel pouvoir, quelle journée) : plus besoin de
  // garder son id ici, `power-sweep.ts` la retrouvera par son état et
  // `target_notified_at is null`.
  const { error: usageErr } = await admin
    .from("power_usages")
    .insert({
      // Plus de jeton : c'est le nombre d'utilisations qui fait foi (quota).
      token_id: null,
      power_id: power.id,
      initiator_id: user.id,
      target_id: parsed.data.targetId ?? null,
      round_id: parsed.data.roundId,
      state: "declared",
      snapshot_before: snapshotBefore,
      event_id: insertedEvent?.id ?? null,
    });

  if (usageErr) {
    // L'événement du Fil a déjà été écrit juste avant (il faut son id pour
    // la ligne `power_usages`) : si celle-ci échoue, il resterait orphelin
    // — un post dans le Fil sans aucun usage derrière lui — donc on le
    // retire avant de répondre.
    if (insertedEvent?.id) {
      await admin.from("events").delete().eq("id", insertedEvent.id);
    }
    // 23505 ne peut venir que de l'index posé par la migration 0070 (un même
    // pouvoir deux fois sur le même match — le refus ci-dessus couvre déjà
    // ce cas en le lisant avant d'écrire, donc n'arrive ici que sur une
    // vraie course, double clic ou double requête) ou d'une autre contrainte
    // (ex. jeton) : les anciens index "une utilisation active par journée"
    // (migration 0038) et "un même pouvoir par journée" (migration 0068)
    // ont tous deux été retirés (migrations 0066 et 0069).
    if (usageErr.code === "23505") {
      return { ok: false, message: `Tu as déjà joué ${power.name} sur ce match.` };
    }
    return { ok: false, message: usageErr.message };
  }

  // La notification poussée à la cible ne part PAS ici, à la déclaration.
  //
  // Avant ce correctif, elle partait immédiatement — avant même le coup
  // d'envoi, avant que la journée soit verrouillée — ce qui ouvrait une
  // fenêtre de riposte (rapport de l'hôte : Sabotage de Hugo contre Pierre,
  // puis riposte de Pierre contre Hugo le même soir, bien avant que les
  // autres matchs de la journée ne ferment) et, pour l'Espion, cassait tout
  // bonnement le secret du pouvoir AVANT le coup d'envoi.
  //
  // Elle est désormais différée : `power_usages.target_notified_at` reste
  // `null` à la déclaration (posé implicitement, pas de colonne à remplir
  // ici), et c'est le balayage périodique (`sweepPowerDeclaredNotifications`,
  // `src/lib/push/power-sweep.ts`, appelé par `/api/push/dispatch` au même
  // rythme que les rappels de verrouillage) qui l'enverra — jamais avant que
  // TOUTE la journée (`round_id`) ait verrouillé, mais TOUJOURS une fois ce
  // moment passé, pour tous les pouvoirs sans exception, Espion compris :
  // demande explicite de l'hôte, après coup savoir qu'on a été observé est
  // amusant, pas un risque, puisque le pronostic visé est déjà public une
  // fois son match verrouillé. Tout ce qu'il faut pour cet envoi différé
  // (qui, quel pouvoir, quelle journée) vit déjà dans la ligne `power_usages`
  // qu'on vient d'insérer : rien n'est perdu.

  revalidatePath("/journee");
  revalidatePath("/classement");
  return {
    ok: true,
    message:
      `${power.emoji} ${power.name} activé !` +
      (quota ? ` Il t'en reste ${quota.remaining - 1} sur ${quota.max}.` : ""),
  };
}

const cancelSchema = z.object({ usageId: z.string().uuid() });

/**
 * Annuler un super-pouvoir qu'on vient de déclarer soi-même — tant que le
 * premier match de la journée n'a pas commencé (demande de l'hôte le 2
 * novembre : Hugo n'arrivait pas à retirer un Duel posé par erreur contre
 * Marc). Passé ce même instant, plus aucune annulation : c'est aussi celui
 * où `declarePower` cesse d'accepter de nouvelles déclarations, et celui à
 * partir duquel la cible commence à être notifiée (`power-sweep.ts`) — avant
 * lui, rien n'est encore visible ni pour la cible ni dans le Fil, donc annuler
 * ici ne permet jamais de « regarder puis se retirer » (cf. l'ancien refus
 * dans `power-banner.tsx`, levé pour cette seule fenêtre de temps).
 *
 * Un pouvoir déjà `accepted`/`resolved` ne peut plus être annulé : l'état
 * `cancelled` est déjà exclu du quota (`CONSUMING_STATES`, `quota.ts`) et du
 * Fil/Vestiaire (`history.ts`) — rien d'autre à faire ici que de poser cet
 * état et de retirer le post qui allait avec.
 */
export async function cancelPowerUsage(
  input: unknown,
): Promise<{ ok: boolean; message: string }> {
  const parsed = cancelSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Données invalides." };

  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return { ok: false, message: "Session expirée." };

  const admin = createAdminClient();

  const { data: usage } = await admin
    .from("power_usages")
    .select("id, initiator_id, round_id, state, event_id, powers:power_id(name)")
    .eq("id", parsed.data.usageId)
    .maybeSingle();
  if (!usage) return { ok: false, message: "Introuvable." };
  if (usage.initiator_id !== user.id) {
    return { ok: false, message: "Ce n'est pas ton pouvoir." };
  }
  if (usage.state !== "declared") {
    return { ok: false, message: "Ce pouvoir ne peut plus être annulé." };
  }

  const firstLockAt = await loadRoundFirstLockTime(admin, usage.round_id as string);
  if (firstLockAt && isLockedAt(firstLockAt)) {
    return {
      ok: false,
      message: "Trop tard : le premier match de la journée a déjà commencé.",
    };
  }

  // Garde anti-course : si deux requêtes se chevauchent (double clic), seule
  // la première trouve encore l'état "declared" et gagne l'annulation.
  const { error, data: cancelled } = await admin
    .from("power_usages")
    .update({ state: "cancelled" })
    .eq("id", usage.id)
    .eq("state", "declared")
    .select("id")
    .maybeSingle();
  if (error) return { ok: false, message: error.message };
  if (!cancelled) return { ok: false, message: "Ce pouvoir ne peut plus être annulé." };

  if (usage.event_id) {
    await admin.from("feed_posts").delete().eq("event_id", usage.event_id);
    await admin.from("events").delete().eq("id", usage.event_id);
  }

  const powerName = (Array.isArray(usage.powers) ? usage.powers[0] : usage.powers)?.name ?? "Pouvoir";

  revalidatePath("/journee");
  revalidatePath("/vestiaire");
  revalidatePath("/classement");
  return { ok: true, message: `${powerName} annulé.` };
}

export async function resolveRoundPowers(
  roundId: string,
): Promise<AdminActionState> {
  const ctx = await requireAdmin();
  const admin = createAdminClient();
  // La saison de la journée réglée, jamais « la » saison courante.
  const { data: round } = await admin
    .from("rounds")
    .select("season_id")
    .eq("id", roundId)
    .single();
  const seasonId = round?.season_id as string | undefined;
  if (!seasonId) return { status: "error", message: "Journée introuvable." };

  // Deuxième vérification, par ligue (audit P0, point 2) : voir recordResult
  // dans src/lib/admin/actions.ts.
  await requireAdmin((await resolveLeagueForSeason(admin, seasonId)) ?? undefined);

  const usages = await loadRoundUsages(admin, roundId);
  const active = usages.filter((u) => u.state === "declared" || u.state === "accepted");

  if (active.length === 0) {
    return { status: "success", message: "Aucun pouvoir à résoudre." };
  }

  const powers = await loadActivePowers(admin);
  const powerMap = new Map(powers.map((p) => [p.id, p]));

  let resolved = 0;
  const skipped: string[] = [];

  for (const usage of active) {
    const power = powerMap.get(usage.powerId);
    if (!power) continue;

    // Un pouvoir présent en base mais sans implémentation ne doit pas faire
    // échouer la clôture entière : on le laisse en attente et on continue.
    const pk = getPower(power.code);
    if (!pk) {
      skipped.push(power.code);
      continue;
    }

    // Un pouvoir déjà résolu match par match (§ resolveFixturePowers) n'est
    // plus dans "declared"/"accepted" à ce stade : `active` ne peut donc pas
    // le contenir deux fois. Même logique de résolution, une seule écriture.
    await applyResolution(admin, seasonId, roundId, usage, power, ctx.userId);
    resolved++;
  }

  await logAdminAction(admin, {
    adminId: ctx.userId,
    action: "round.settled",
    entityType: "round",
    entityId: roundId,
    reason: `${resolved} pouvoir(s) résolu(s)`,
    event: { roundId },
  });

  revalidatePath("/journee");
  revalidatePath("/classement");
  return {
    status: "success",
    message: `${resolved} pouvoir(s) résolu(s).`,
    details:
      skipped.length > 0
        ? [`Sans implémentation, laissés en attente : ${skipped.join(", ")}`]
        : undefined,
  };
}

/**
 * Régler le nombre d'utilisations d'un pouvoir, depuis l'admin.
 *
 * Le plafond vit dans `powers.config`, pas dans le code : rééquilibrer le jeu
 * ne doit jamais demander un redéploiement. Les utilisations déjà déclarées
 * gardent leur rang fige dans leur snapshot — relever le plafond n'efface pas
 * l'histoire, il ouvre seulement la suite.
 */
export async function setPowerMaxUses(
  input: unknown,
): Promise<AdminActionState> {
  const schema = z.object({
    powerId: z.string().uuid(),
    maxUses: z.number().int().min(0).max(50),
  });

  const ctx = await requireAdmin();
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { status: "error", message: "Nombre invalide (0 à 50)." };

  const admin = createAdminClient();

  const { data: power } = await admin
    .from("powers")
    .select("id, name, config")
    .eq("id", parsed.data.powerId)
    .single();
  if (!power) return { status: "error", message: "Pouvoir introuvable." };

  const config = ((power.config as Record<string, unknown>) ?? {});
  const before = config.max_uses_per_player ?? null;

  const { error } = await admin
    .from("powers")
    .update({ config: { ...config, max_uses_per_player: parsed.data.maxUses } })
    .eq("id", parsed.data.powerId);
  if (error) return { status: "error", message: error.message };

  await logAdminAction(admin, {
    adminId: ctx.userId,
    action: "settings.updated",
    entityType: "app_setting",
    entityId: parsed.data.powerId,
    before: { max_uses_per_player: before },
    after: { max_uses_per_player: parsed.data.maxUses },
    reason: `${power.name as string} : ${parsed.data.maxUses} utilisation(s) par joueur`,
  });

  revalidatePath("/admin/pouvoirs");
  revalidatePath("/journee");
  revalidatePath("/classement");
  return {
    status: "success",
    message:
      parsed.data.maxUses === 0
        ? `${power.name as string} est désormais désactivé.`
        : `${power.name as string} : ${parsed.data.maxUses} utilisation(s) par joueur.`,
  };
}

export async function togglePower(
  powerId: string,
  active: boolean,
): Promise<AdminActionState> {
  const ctx = await requireAdmin();
  const admin = createAdminClient();

  const { data: power } = await admin
    .from("powers")
    .select("id, code, name, is_active")
    .eq("id", powerId)
    .single();
  if (!power) return { status: "error", message: "Pouvoir introuvable." };

  await admin.from("powers").update({ is_active: active }).eq("id", powerId);

  await logAdminAction(admin, {
    adminId: ctx.userId,
    action: "settings.updated",
    entityType: "app_setting",
    entityId: powerId,
    before: { is_active: power.is_active },
    after: { is_active: active },
    reason: `${power.name as string} ${active ? "activé" : "désactivé"}`,
  });

  revalidatePath("/admin/pouvoirs");
  revalidatePath("/journee");
  return { status: "success", message: `${power.name as string} ${active ? "activé" : "désactivé"}.` };
}

/**
 * Remettre tous les compteurs de pouvoirs à neuf.
 *
 * On ne supprime rien : les utilisations passées restent dans `power_usages`,
 * le fil du Vestiaire et l'onglet Super-pouvoirs continuent de les raconter, et
 * les points déjà distribués ne bougent pas. Seule la ligne de départ du quota
 * avance — tout ce qui précède cesse de compter.
 */
export async function resetPowerQuotas(): Promise<AdminActionState> {
  const ctx = await requireAdmin();
  const admin = createAdminClient();

  const settings = await loadSettings(admin);
  const before = quotaResetAt(settings);
  const now = new Date().toISOString();

  const { error } = await admin
    .from("app_settings")
    .upsert({ key: QUOTA_RESET_KEY, value: now }, { onConflict: "key" });
  if (error) return { status: "error", message: error.message };

  await logAdminAction(admin, {
    adminId: ctx.userId,
    action: "settings.updated",
    entityType: "app_setting",
    entityId: null,
    before: { [QUOTA_RESET_KEY]: before },
    after: { [QUOTA_RESET_KEY]: now },
    reason: "Compteurs de super-pouvoirs remis à zéro pour tous les joueurs",
  });

  revalidatePath("/admin/pouvoirs");
  revalidatePath("/journee");
  revalidatePath("/classement");
  return {
    status: "success",
    message: "Compteurs remis à neuf : chaque joueur retrouve son quota complet.",
  };
}
