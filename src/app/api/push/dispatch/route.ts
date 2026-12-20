import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { queueAll } from "@/lib/push/reminders";
import { flushDue } from "@/lib/push/notify";
import { logger } from "@/lib/log";

/**
 * Appelé par le planificateur Cloudflare, protégé par le secret partagé.
 * Met en file ce qui est dû, puis envoie ce qui est prêt.
 */
export async function POST(request: Request) {
  const secret = process.env.SYNC_SECRET;
  const provided =
    request.headers.get("x-sync-secret") ??
    new URL(request.url).searchParams.get("secret");

  if (!secret || provided !== secret) {
    return NextResponse.json({ error: "Accès refusé." }, { status: 401 });
  }

  const admin = createAdminClient();

  // Pouls du planificateur : cette route est la SEULE appelée à CHAQUE
  // réveil du Worker Cloudflare (toutes les 2 minutes), sans condition —
  // contrairement aux synchros calendrier/direct, throttlées et parfois
  // légitimement silencieuses plusieurs heures. Un rapprochement d'URL raté
  // (`worker/wrangler.toml` pointant sur une appli qui n'existe plus ou n'a
  // pas ses secrets, cf. l'incident du 15 novembre — plus d'un mois de
  // synchro silencieusement coupée, personne ne s'en est aperçu) se voit
  // DIRECTEMENT ici : si ce pouls ne bouge plus, rien n'arrive à l'appli,
  // point final. `/admin/synchronisation` l'affiche en rouge au-delà de 10
  // minutes de silence (voir ce fichier). Écrit même si rien n'est dû à
  // envoyer, et même en cas d'échec plus bas : la requête est bien arrivée.
  await admin
    .from("app_settings")
    .upsert({ key: "ops.last_dispatch_ping", value: new Date().toISOString() }, { onConflict: "key" });

  try {
    const queued = await queueAll(admin);
    const sent = await flushDue(admin);
    return NextResponse.json({ ok: true, ...queued, sent });
  } catch (error) {
    logger.error("push.dispatch.failed", { error });
    return NextResponse.json({ error: "Échec de l'envoi." }, { status: 500 });
  }
}
