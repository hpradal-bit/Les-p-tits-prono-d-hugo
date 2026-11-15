// Configuration OpenNext pour Cloudflare — gabarit par défaut, sans cache
// incrémental R2 : l'appli est quasi entièrement en rendu dynamique
// (force-dynamic un peu partout), rien à mettre en cache entre deux requêtes.
import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig({});
