import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compactDate,
  computeLocksAt,
  computeRoundLocksAt,
  evaluateWindow,
  groupByWeekend,
  localDateKey,
  rangeAround,
  weekendAnchor,
  paceToQuota,
  minutesLeftInDay,
} from "./schedule.ts";

// --- Verrouillage ------------------------------------------------------------

test("verrouillage : deux heures avant le coup d'envoi", () => {
  assert.equal(computeLocksAt("2026-09-05T19:05:00.000Z", 120), "2026-09-05T17:05:00.000Z");
});

test("verrouillage : le délai vient du barème, pas d'une constante", () => {
  const kickoff = "2026-09-05T19:05:00.000Z";
  assert.equal(computeLocksAt(kickoff, 15), "2026-09-05T18:50:00.000Z");
  assert.equal(computeLocksAt(kickoff, 1440), "2026-09-04T19:05:00.000Z");
  assert.equal(computeLocksAt(kickoff, 0), kickoff);
});

// --- Verrouillage par journée ------------------------------------------------

test("computeRoundLocksAt : verrouille sur le PREMIER match, jamais le sien propre", () => {
  const kickoffs = [
    "2026-09-06T13:00:00.000Z", // samedi 14h
    "2026-09-06T15:30:00.000Z",
    "2026-09-07T18:00:00.000Z", // dimanche 20h, le plus tardif
  ];
  // Même verrouillage pour les trois, calculé sur le plus matinal (13h) − 5 min.
  assert.equal(computeRoundLocksAt(kickoffs, 5), "2026-09-06T12:55:00.000Z");
});

test("computeRoundLocksAt : l'ordre des matchs fournis ne change rien", () => {
  const kickoffs = ["2026-09-07T18:00:00.000Z", "2026-09-06T13:00:00.000Z"];
  assert.equal(computeRoundLocksAt(kickoffs, 5), computeRoundLocksAt([...kickoffs].reverse(), 5));
});

test("computeRoundLocksAt : un seul match se comporte comme computeLocksAt", () => {
  const kickoff = "2026-09-06T13:00:00.000Z";
  assert.equal(computeRoundLocksAt([kickoff], 5), computeLocksAt(kickoff, 5));
});

test("computeRoundLocksAt : sans aucun match, lève plutôt que de verrouiller n'importe quand", () => {
  assert.throws(() => computeRoundLocksAt([], 5), /aucun match/);
});

test("computeRoundLocksAt : une date illisible parmi d'autres lève aussi", () => {
  assert.throws(() => computeRoundLocksAt(["2026-09-06T13:00:00.000Z", "bientôt"], 5), /illisible/);
});

test("verrouillage : une date illisible lève, elle ne produit pas de NaN", () => {
  assert.throws(() => computeLocksAt("bientôt", 120), /illisible/);
  // Un délai absurde ne verrouille pas après le coup d'envoi.
  assert.equal(computeLocksAt("2026-09-05T19:05:00.000Z", -60), "2026-09-05T19:05:00.000Z");
});

// --- Dates locales -----------------------------------------------------------

test("date locale : un match du samedi 23 h à Paris reste un samedi", () => {
  // 2026-09-05T21:00Z = dimanche 6 septembre 23 h ? Non : samedi 23 h à Paris.
  assert.equal(localDateKey("2026-09-05T21:00:00.000Z"), "2026-09-05");
  // 22 h 30 UTC un samedi = dimanche 0 h 30 à Paris.
  assert.equal(localDateKey("2026-09-05T22:30:00.000Z"), "2026-09-06");
});

test("format compact : AAAA-MM-JJ → AAAAMMJJ", () => {
  assert.equal(compactDate("2026-09-05"), "20260905");
});

test("plage : marge avant et après une date", () => {
  assert.deepEqual(rangeAround("2026-09-05", 1, 2), { from: "2026-09-04", to: "2026-09-07" });
});

// --- Regroupement en journées ------------------------------------------------

test("week-end : jeudi à dimanche appartiennent à la même journée", () => {
  const samedi = "2026-09-05";
  assert.equal(weekendAnchor("2026-09-03T19:00:00.000Z"), samedi); // jeudi
  assert.equal(weekendAnchor("2026-09-04T19:00:00.000Z"), samedi); // vendredi
  assert.equal(weekendAnchor("2026-09-05T13:00:00.000Z"), samedi); // samedi
  assert.equal(weekendAnchor("2026-09-06T19:00:00.000Z"), samedi); // dimanche
});

test("week-end : un match décalé au lundi reste rattaché au week-end passé", () => {
  assert.equal(weekendAnchor("2026-09-07T19:00:00.000Z"), "2026-09-05");
});

test("week-end : deux week-ends consécutifs ne se mélangent pas", () => {
  const groups = groupByWeekend(
    [
      "2026-09-12T13:00:00.000Z",
      "2026-09-05T13:00:00.000Z",
      "2026-09-06T13:00:00.000Z",
      "2026-09-11T19:00:00.000Z",
    ],
    (k) => k,
  );
  assert.equal(groups.length, 2);
  assert.equal(groups[0].anchor, "2026-09-05");
  assert.equal(groups[0].items.length, 2);
  assert.equal(groups[1].anchor, "2026-09-12");
  assert.equal(groups[1].items.length, 2);
});

// --- Fenêtres de match : le nerf du quota -----------------------------------

const settings = {
  liveIntervalMinutes: 5,
  idleIntervalMinutes: 60,
  matchWindowMinutes: 135,
};

test("fenêtre : un mardi sans match, on repasse dans une heure", () => {
  const now = new Date("2026-11-17T10:00:00.000Z");
  const verdict = evaluateWindow(
    now,
    [{ kickoffAt: "2026-11-21T14:30:00.000Z", status: "scheduled" }],
    settings,
  );
  assert.equal(verdict.inWindow, false);
  assert.equal(verdict.nextCheckAt, "2026-11-17T11:00:00.000Z");
});

test("fenêtre : pendant un match, on repasse dans cinq minutes", () => {
  const now = new Date("2026-09-05T13:30:00.000Z");
  const verdict = evaluateWindow(
    now,
    [{ kickoffAt: "2026-09-05T12:30:00.000Z", status: "live" }],
    settings,
  );
  assert.equal(verdict.inWindow, true);
  assert.equal(verdict.nextCheckAt, "2026-09-05T13:35:00.000Z");
  assert.equal(verdict.activeKickoffs.length, 1);
});

test("fenêtre : elle s'ouvre juste avant le coup d'envoi", () => {
  const kickoff = "2026-09-05T19:05:00.000Z";
  const fixtures = [{ kickoffAt: kickoff, status: "scheduled" }];
  assert.equal(evaluateWindow(new Date("2026-09-05T18:55:00Z"), fixtures, settings).inWindow, false);
  assert.equal(evaluateWindow(new Date("2026-09-05T19:01:00Z"), fixtures, settings).inWindow, true);
});

test("fenêtre : elle se referme 2 h 15 après le coup d'envoi", () => {
  const fixtures = [{ kickoffAt: "2026-09-05T12:30:00.000Z", status: "finished" }];
  assert.equal(evaluateWindow(new Date("2026-09-05T14:44:00Z"), fixtures, settings).inWindow, true);
  assert.equal(evaluateWindow(new Date("2026-09-05T14:46:00Z"), fixtures, settings).inWindow, false);
});

test("fenêtre : un résultat officiel ne rouvre pas de fenêtre", () => {
  const now = new Date("2026-09-05T13:30:00.000Z");
  const verdict = evaluateWindow(
    now,
    [{ kickoffAt: "2026-09-05T12:30:00.000Z", status: "official" }],
    settings,
  );
  assert.equal(verdict.inWindow, false);
});

test("fenêtre : un match annulé est ignoré", () => {
  const verdict = evaluateWindow(
    new Date("2026-09-05T13:30:00.000Z"),
    [{ kickoffAt: "2026-09-05T12:30:00.000Z", status: "cancelled" }],
    settings,
  );
  assert.equal(verdict.inWindow, false);
});

test("fenêtre : on ne dort jamais au-delà du prochain coup d'envoi", () => {
  // Prochain match dans 20 minutes : inutile d'attendre une heure.
  const now = new Date("2026-09-05T12:00:00.000Z");
  const verdict = evaluateWindow(
    now,
    [{ kickoffAt: "2026-09-05T12:20:00.000Z", status: "scheduled" }],
    settings,
  );
  assert.equal(verdict.inWindow, false);
  assert.equal(verdict.nextCheckAt, "2026-09-05T12:15:00.000Z");
});

test("fenêtre : un samedi de Top 14 tient dans le quota de 100 requêtes", () => {
  // Deux créneaux, comme dans l'audit : 14 h 30 et 21 h 05 (heure de Paris).
  const fixtures = [
    { kickoffAt: "2026-09-05T12:30:00.000Z", status: "scheduled" },
    { kickoffAt: "2026-09-05T19:05:00.000Z", status: "scheduled" },
  ];

  let now = new Date("2026-09-05T00:00:00.000Z");
  const end = new Date("2026-09-06T00:00:00.000Z");
  let calls = 0;

  // On rejoue une journée entière en suivant les consignes du planificateur.
  while (now < end && calls < 500) {
    const verdict = evaluateWindow(now, fixtures, settings);
    calls += 1;
    now = new Date(verdict.nextCheckAt);
  }

  // ~18 passages horaires + 2 fenêtres de 27 passages : on reste sous 100.
  assert.ok(calls < 100, `attendu moins de 100 appels, obtenu ${calls}`);
  assert.ok(calls > 40, `attendu un suivi réel du direct, obtenu ${calls}`);
});

/**
 * Cadence et quota.
 *
 * Le scénario redouté n'est pas de dépasser le quota, c'est *quand* : si le
 * fournisseur gratuit tombe un samedi après-midi, celui qui a un quota prend
 * le relais à cadence de match et s'épuise vers 17 h — il ne reste alors plus
 * rien pour la fin de journée, au pire moment de la semaine.
 */
test("sans quota, la cadence demandée est respectée telle quelle", () => {
  // ESPN n'a pas de quota et ne doit pas payer la prudence due à un autre.
  assert.equal(paceToQuota(10, null, 600), 10);
});

test("un quota confortable ne ralentit rien", () => {
  // 100 appels pour 600 minutes : un toutes les 6 minutes serait tenable,
  // donc les 10 demandées passent sans retouche.
  assert.equal(paceToQuota(10, 100, 600), 10);
});

test("un quota serré espace les passages", () => {
  // 10 appels restants pour 600 minutes : un toutes les 60 minutes.
  assert.equal(paceToQuota(10, 10, 600), 60);
});

test("la cadence n'est jamais accélérée par le quota", () => {
  // Beaucoup de quota et peu de temps ne doit pas resserrer l'intervalle.
  assert.equal(paceToQuota(30, 1000, 60), 30);
});

test("un quota épuisé fait attendre le renouvellement", () => {
  assert.equal(paceToQuota(10, 0, 420), 420);
  assert.equal(paceToQuota(10, -5, 420), 420);
});

test("un quota épuisé en fin de journée n'accélère pas non plus", () => {
  // Cinq minutes avant minuit, l'intervalle demandé reste le plancher.
  assert.equal(paceToQuota(10, 0, 5), 10);
});

test("les minutes restantes se comptent jusqu'à minuit UTC", () => {
  assert.equal(minutesLeftInDay(new Date("2026-09-05T23:00:00.000Z")), 60);
  assert.equal(minutesLeftInDay(new Date("2026-09-05T00:00:00.000Z")), 1440);
  // Jamais zéro : un intervalle nul ferait tourner le planificateur en boucle.
  assert.ok(minutesLeftInDay(new Date("2026-09-05T23:59:59.000Z")) >= 1);
});

test("un samedi de Top 14 tient dans le quota gratuit", () => {
  // Cas concret : 21 h de match restantes après une bascule à 14 h, 98 appels
  // encore disponibles. La cadence doit rester utile, pas s'effondrer.
  const interval = paceToQuota(10, 98, 600);
  assert.equal(interval, 10);
  assert.ok(600 / interval <= 98, "le budget doit couvrir la fin de journée");
});
