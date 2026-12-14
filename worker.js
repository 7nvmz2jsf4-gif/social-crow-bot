// Bot d'administration de Social Club Store (Cloudflare Worker)
// - Le propriétaire gère les produits et envoie des annonces depuis sa discussion avec le bot
// - Les clients qui écrivent au bot reçoivent les annonces (/stop pour se désabonner)
//
// Variables à définir dans Cloudflare (Settings > Variables and secrets) :
//   BOT_TOKEN, GITHUB_TOKEN, WEBHOOK_SECRET  (secrets)
//   OWNER_ID, GITHUB_REPO, SHOP_URL, CHANNEL_ID (facultatif)
// Liaison KV à créer : nom de variable KV

const BRANCH = "main";
const FICHIER = "products.json";
const IMAGE_PAR_DEFAUT = "coming-soon.png.PNG";
const LOT = 20; // envois par minute en dehors du premier lot (limite Cloudflare gratuit)
const GH = "https://api.github.com";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/setup") return installer(env, url);
    if (req.method !== "POST") return new Response("ok");
    if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== String(env.WEBHOOK_SECRET || "").trim()) {
      return new Response("interdit", { status: 401 });
    }
    let u;
    try {
      u = await req.json();
    } catch (e) {
      return new Response("requête invalide", { status: 400 });
    }
    try {
      await traiter(env, u);
    } catch (e) {
      console.log("ERREUR", e && e.stack ? e.stack : e);
      try {
        await tg(env, "sendMessage", {
          chat_id: Number(env.OWNER_ID),
          text: "Erreur : " + (e && e.message ? e.message : e),
        });
      } catch (e2) {}
    }
    return new Response("ok");
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(traiterEnvoi(env));
  },
};

/* ---------- Installation du webhook (sans taper le token dans un lien) ---------- */

async function installer(env, url) {
  const secret = String(env.WEBHOOK_SECRET || "").trim();
  if (!secret || url.searchParams.get("cle") !== secret) {
    return new Response("clé invalide", { status: 401 });
  }
  const rapport = {};
  try {
    rapport.getMe = await tg(env, "getMe", {});
    rapport.setWebhook = await tg(env, "setWebhook", {
      url: url.origin + "/",
      secret_token: secret,
      allowed_updates: ["message", "callback_query", "my_chat_member"],
    });
    rapport.configuration = {
      BOT_TOKEN: !!jeton(env),
      GITHUB_TOKEN: !!env.GITHUB_TOKEN,
      OWNER_ID: !!env.OWNER_ID,
      KV: !!env.KV,
      CHANNEL_ID: !!env.CHANNEL_ID,
    };
  } catch (e) {
    rapport.erreur = String(e && e.message ? e.message : e);
  }
  return new Response(JSON.stringify(rapport, null, 2), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/* ---------- Outils ---------- */

function jeton(env) {
  return String(env.BOT_TOKEN || "").trim();
}

async function tg(env, method, body) {
  const r = await fetch("https://api.telegram.org/bot" + jeton(env) + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

function dire(env, chat, text, markup) {
  const body = { chat_id: chat, text };
  if (markup) body.reply_markup = markup;
  return tg(env, "sendMessage", body);
}

function estProprio(env, id) {
  return String(id) === String(env.OWNER_ID);
}

async function lireEtat(env) {
  const s = await env.KV.get("etat");
  return s ? JSON.parse(s) : null;
}

async function ecrireEtat(env, etat) {
  if (etat) await env.KV.put("etat", JSON.stringify(etat));
  else await env.KV.delete("etat");
}

function enBase64(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function deBase64(s) {
  const bin = atob(s.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/* ---------- GitHub (products.json et photos) ---------- */

function enTetesGh(env) {
  return {
    Authorization: "Bearer " + env.GITHUB_TOKEN,
    "User-Agent": "social-store-bot",
    Accept: "application/vnd.github+json",
  };
}

async function ghEcrire(env, chemin, contenuB64, message, sha) {
  const body = { message, content: contenuB64, branch: BRANCH };
  if (sha) body.sha = sha;
  const r = await fetch(GH + "/repos/" + env.GITHUB_REPO + "/contents/" + chemin, {
    method: "PUT",
    headers: { ...enTetesGh(env), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const t = await r.text();
    const e = new Error("GitHub " + r.status + " : " + t.slice(0, 160));
    e.status = r.status;
    throw e;
  }
  return r.json();
}

async function chargerProduits(env) {
  const r = await fetch(
    GH + "/repos/" + env.GITHUB_REPO + "/contents/" + FICHIER + "?ref=" + BRANCH + "&t=" + Date.now(),
    { headers: enTetesGh(env) }
  );
  if (!r.ok) throw new Error("Lecture de products.json impossible (" + r.status + ")");
  const j = await r.json();
  return { sha: j.sha, liste: JSON.parse(deBase64(j.content)) };
}

async function modifierProduits(env, fn, message) {
  for (let essai = 0; essai < 2; essai++) {
    const { sha, liste } = await chargerProduits(env);
    fn(liste);
    const contenu = enBase64(new TextEncoder().encode(JSON.stringify(liste, null, 2) + "\n"));
    try {
      await ghEcrire(env, FICHIER, contenu, message, sha);
      return liste;
    } catch (e) {
      if (e.status === 409 && essai === 0) continue;
      throw e;
    }
  }
}

function trouverImage(m) {
  if (m.photo && m.photo.length) return m.photo[m.photo.length - 1].file_id;
  if (m.document && m.document.mime_type && m.document.mime_type.startsWith("image/")) return m.document.file_id;
  return null;
}

async function envoyerPhoto(env, idProduit, fileId) {
  const info = await tg(env, "getFile", { file_id: fileId });
  if (!info.ok) throw new Error("Impossible de récupérer la photo");
  const chemin = info.result.file_path;
  const res = await fetch("https://api.telegram.org/file/bot" + jeton(env) + "/" + chemin);
  if (!res.ok) throw new Error("Téléchargement de la photo impossible");
  const buf = await res.arrayBuffer();
  const ext = (chemin.split(".").pop() || "jpg").toLowerCase();
  const nom = "images/p" + idProduit + "-" + Date.now() + "." + ext;
  await ghEcrire(env, nom, enBase64(buf), "Photo du produit " + idProduit);
  return nom;
}

function lireOptions(texte) {
  return texte
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const morceaux = l.split("|");
      let prix = morceaux[0].trim();
      const poids = morceaux.slice(1).join("|").trim();
      if (/^\d+([.,]\d+)?$/.test(prix)) prix += " €";
      return { prix, poids };
    })
    .filter((o) => o.prix);
}

function fiche(p) {
  const opts = p.options && p.options.length ? p.options : [{ prix: p.prix || "", poids: "" }];
  const lignes = opts.map((o) => "• " + o.prix + (o.poids ? " — " + o.poids : "")).join("\n");
  return "#" + p.id + " " + p.nom + "\n\n" + lignes + "\n\n" + (p.description || "(pas de description)");
}

/* ---------- Aiguillage ---------- */

async function traiter(env, u) {
  if (u.my_chat_member) return statutChat(env, u.my_chat_member);
  if (u.callback_query) return bouton(env, u.callback_query);
  if (u.message && u.message.chat.type === "private") {
    return estProprio(env, u.message.from.id) ? messageProprio(env, u.message) : messageClient(env, u.message);
  }
}

/* ---------- Clients ---------- */

async function messageClient(env, m) {
  const id = m.chat.id;
  const texte = (m.text || "").trim();
  if (texte === "/stop") {
    await env.KV.delete("u:" + id);
    await env.KV.put("off:" + id, "1");
    return dire(env, id, "C'est noté, tu ne recevras plus les annonces. Envoie /start pour les recevoir à nouveau.");
  }
  if (texte.startsWith("/start")) {
    await env.KV.delete("off:" + id);
    await env.KV.put("u:" + id, (m.from && m.from.first_name) || "");
  } else if (!(await env.KV.get("off:" + id))) {
    await env.KV.put("u:" + id, (m.from && m.from.first_name) || "");
  }
  return dire(
    env,
    id,
    "Bienvenue sur Social Club Store. Ouvre la boutique avec le bouton ci-dessous.\n\nEnvoie /stop pour ne plus recevoir les annonces.",
    { inline_keyboard: [[{ text: "Ouvrir la boutique", web_app: { url: env.SHOP_URL } }]] }
  );
}

async function statutChat(env, c) {
  if (c.chat.type !== "private") return;
  const s = c.new_chat_member.status;
  if (s === "kicked" || s === "left") await env.KV.delete("u:" + c.chat.id);
}

async function listerClients(env) {
  const ids = [];
  let cursor;
  do {
    const r = await env.KV.list({ prefix: "u:", cursor });
    for (const k of r.keys) ids.push(Number(k.name.slice(2)));
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return ids;
}

/* ---------- Propriétaire : menus ---------- */

const CLAVIER_MENU = {
  inline_keyboard: [
    [{ text: "Mes produits", callback_data: "list" }],
    [{ text: "Ajouter un produit", callback_data: "add" }],
    [{ text: "Envoyer une annonce", callback_data: "ann" }],
  ],
};

function montrerMenu(env, chat) {
  return dire(env, chat, "Que veux-tu faire ?", CLAVIER_MENU);
}

async function montrerProduits(env, chat) {
  const { liste } = await chargerProduits(env);
  const rangees = liste.map((p) => [{ text: "#" + p.id + " " + p.nom, callback_data: "prod:" + p.id }]);
  rangees.push([{ text: "Ajouter un produit", callback_data: "add" }]);
  rangees.push([{ text: "Menu", callback_data: "menu" }]);
  return dire(env, chat, "Tes produits (touche-en un pour le modifier) :", { inline_keyboard: rangees });
}

async function montrerProduit(env, chat, id) {
  const { liste } = await chargerProduits(env);
  const p = liste.find((x) => Number(x.id) === id);
  if (!p) return dire(env, chat, "Produit introuvable.", CLAVIER_MENU);
  return dire(env, chat, fiche(p), {
    inline_keyboard: [
      [
        { text: "Nom", callback_data: "edit:" + id + ":nom" },
        { text: "Description", callback_data: "edit:" + id + ":desc" },
      ],
      [
        { text: "Prix / options", callback_data: "edit:" + id + ":opts" },
        { text: "Photos / vidéos", callback_data: "media:" + id },
      ],
      [{ text: "Supprimer", callback_data: "del:" + id }],
      [{ text: "Retour", callback_data: "list" }],
    ],
  });
}

const INVITES = {
  nom: "Envoie le nouveau nom.",
  desc: "Envoie la nouvelle description.",
  opts: "Envoie les prix, un par ligne, au format « prix | poids ». Exemple :\n20 € | 100g\n50 € | 300g",
  img: "Envoie la nouvelle photo.",
};

/* ---------- Photos et vidéos d'un produit ---------- */

const REGLE_VIDEO = /^[A-Za-z0-9._\/-]+\.(mp4|mov|m4v|webm)$/i;

// Liste des médias (si le produit n'a pas encore de liste, on part de sa photo)
function listeMedias(p) {
  if (Array.isArray(p.medias)) return p.medias;
  return p.image && p.image !== IMAGE_PAR_DEFAUT ? [{ type: "image", src: p.image }] : [];
}

function initMedias(p) {
  p.medias = listeMedias(p).slice();
}

// La photo de couverture (grille + aperçu vidéo) = première photo de la liste
function majCouverture(p) {
  const m = p.medias.find((x) => x.type !== "video");
  p.image = m ? m.src : IMAGE_PAR_DEFAUT;
}

async function fichierExiste(env, chemin) {
  const seg = chemin.split("/").map(encodeURIComponent).join("/");
  const r = await fetch(GH + "/repos/" + env.GITHUB_REPO + "/contents/" + seg + "?ref=" + BRANCH, {
    headers: enTetesGh(env),
  });
  return r.ok;
}

async function montrerMedias(env, chat, id) {
  const { liste } = await chargerProduits(env);
  const p = liste.find((x) => Number(x.id) === id);
  if (!p) return dire(env, chat, "Produit introuvable.", CLAVIER_MENU);
  const m = listeMedias(p);
  const lignes = m.length
    ? m.map((x, i) => i + 1 + ". " + (x.type === "video" ? "vidéo" : "photo") + " — " + x.src).join("\n")
    : "Aucune pour l'instant.";
  const rangees = [
    [
      { text: "Ajouter une photo", callback_data: "madd:" + id + ":img" },
      { text: "Ajouter une vidéo", callback_data: "madd:" + id + ":vid" },
    ],
  ];
  m.forEach((x, i) => {
    const r = [{ text: "Supprimer " + (i + 1), callback_data: "mdel:" + id + ":" + i }];
    if (i > 0) r.push({ text: "Mettre " + (i + 1) + " en premier", callback_data: "mtop:" + id + ":" + i });
    rangees.push(r);
  });
  rangees.push([{ text: "Retour", callback_data: "prod:" + id }]);
  return dire(
    env,
    chat,
    "Photos et vidéos de « " + p.nom + " », dans l'ordre d'affichage :\n\n" + lignes +
      "\n\nLa première s'affiche en premier. Une vidéo se lance toute seule, sans son.",
    { inline_keyboard: rangees }
  );
}

function clavierTermine(id) {
  return { inline_keyboard: [[{ text: "Terminé", callback_data: "media:" + id }]] };
}

/* ---------- Propriétaire : boutons ---------- */

async function bouton(env, q) {
  await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
  if (!estProprio(env, q.from.id) || !q.message) return;
  const chat = q.message.chat.id;
  const [a, b, c] = (q.data || "").split(":");

  if (a === "menu") {
    await ecrireEtat(env, null);
    return montrerMenu(env, chat);
  }
  if (a === "list") return montrerProduits(env, chat);
  if (a === "prod") return montrerProduit(env, chat, Number(b));

  if (a === "add") {
    await ecrireEtat(env, { step: "add_nom", data: {} });
    return dire(env, chat, "Nom du produit ?\n(/annuler pour arrêter)");
  }
  if (a === "media") {
    await ecrireEtat(env, null);
    return montrerMedias(env, chat, Number(b));
  }
  if (a === "madd") {
    const id = Number(b);
    if (c === "img") {
      await ecrireEtat(env, { step: "media_img", id });
      return dire(env, chat, "Envoie la photo (tu peux en envoyer plusieurs à la suite).\n(/annuler pour arrêter)", clavierTermine(id));
    }
    if (c === "vid") {
      await ecrireEtat(env, { step: "media_vid", id });
      return dire(
        env,
        chat,
        "1) Envoie ta vidéo sur la boutique (MP4, moins de 25 Mo) :\nhttps://github.com/" + env.GITHUB_REPO + "/upload/main\n\n" +
          "2) Puis envoie-moi ici le nom exact du fichier, par exemple : demo.mp4\n(/annuler pour arrêter)",
        clavierTermine(id)
      );
    }
    return;
  }
  if (a === "mdel" || a === "mtop") {
    const id = Number(b);
    const i = Number(c);
    await modifierProduits(env, (l) => {
      const p = l.find((x) => Number(x.id) === id);
      if (!p) throw new Error("Produit introuvable");
      initMedias(p);
      if (!(i >= 0 && i < p.medias.length)) return;
      if (a === "mdel") p.medias.splice(i, 1);
      else p.medias.unshift(p.medias.splice(i, 1)[0]);
      majCouverture(p);
    }, a === "mdel" ? "Suppression d'un média du produit " + id : "Ordre des médias du produit " + id);
    return montrerMedias(env, chat, id);
  }
  if (a === "edit") {
    if (c === "img") return montrerMedias(env, chat, Number(b));
    if (!INVITES[c]) return;
    await ecrireEtat(env, { step: "edit", id: Number(b), field: c });
    return dire(env, chat, INVITES[c] + "\n(/annuler pour arrêter)");
  }
  if (a === "del") {
    return dire(env, chat, "Supprimer ce produit pour de bon ?", {
      inline_keyboard: [
        [{ text: "Oui, supprimer", callback_data: "delok:" + b }],
        [{ text: "Non", callback_data: "prod:" + b }],
      ],
    });
  }
  if (a === "delok") {
    const id = Number(b);
    await modifierProduits(env, (l) => {
      const i = l.findIndex((x) => Number(x.id) === id);
      if (i >= 0) l.splice(i, 1);
    }, "Suppression du produit " + id);
    return dire(env, chat, "Produit supprimé. Il disparaît de la boutique dans environ une minute.", CLAVIER_MENU);
  }

  if (a === "ann") return lancerAnnonce(env, chat);

  if (a === "dest") {
    const st = await lireEtat(env);
    if (!st || st.step !== "ann_dest") return;
    st.data.dest = b;
    st.step = "ann_ok";
    await ecrireEtat(env, st);
    const n = (await listerClients(env)).length;
    const cible =
      b === "c" ? "le canal" : b === "u" ? n + " contact(s)" : "le canal et " + n + " contact(s)";
    return dire(env, chat, "Envoyer l'annonce à : " + cible + " ?", {
      inline_keyboard: [
        [{ text: "Envoyer", callback_data: "go" }],
        [{ text: "Annuler", callback_data: "menu" }],
      ],
    });
  }

  if (a === "go") {
    const st = await lireEtat(env);
    if (!st || st.step !== "ann_ok") return;
    const { from, msg, dest } = st.data;
    await ecrireEtat(env, null);
    const rapport = [];

    if (dest === "c" || dest === "b") {
      const r = await tg(env, "copyMessage", { chat_id: env.CHANNEL_ID, from_chat_id: from, message_id: msg });
      rapport.push(r.ok ? "Canal : envoyé" : "Canal : échec (" + (r.description || "erreur") + ")");
    }
    if (dest === "u" || dest === "b") {
      if (await env.KV.get("envoi")) {
        rapport.push("Contacts : un envoi est déjà en cours, réessaie plus tard");
      } else {
        const cibles = await listerClients(env);
        if (!cibles.length) {
          rapport.push("Contacts : personne n'est abonné pour l'instant");
        } else {
          await env.KV.put(
            "envoi",
            JSON.stringify({ from, msg, cibles, idx: 0, envoyes: 0, echecs: 0, chat })
          );
          rapport.push("Contacts : envoi lancé vers " + cibles.length + " personne(s)");
        }
      }
    }
    await dire(env, chat, rapport.join("\n"), CLAVIER_MENU);
    return traiterEnvoi(env);
  }
}

/* ---------- Propriétaire : messages ---------- */

async function lancerAnnonce(env, chat) {
  await ecrireEtat(env, { step: "ann_msg", data: {} });
  return dire(
    env,
    chat,
    "Envoie l'annonce (texte, ou photo avec légende). Je la copierai telle quelle.\n(/annuler pour arrêter)"
  );
}

async function messageProprio(env, m) {
  const chat = m.chat.id;
  const texte = (m.text || "").trim();

  if (texte === "/annuler") {
    await ecrireEtat(env, null);
    return dire(env, chat, "Annulé.", CLAVIER_MENU);
  }
  if (texte === "/start" || texte === "/menu") {
    await ecrireEtat(env, null);
    return montrerMenu(env, chat);
  }
  if (texte === "/produits") return montrerProduits(env, chat);
  if (texte === "/annonce") return lancerAnnonce(env, chat);

  const st = await lireEtat(env);
  if (!st) return montrerMenu(env, chat);

  if (st.step === "ann_msg") {
    st.data = { from: chat, msg: m.message_id };
    st.step = "ann_dest";
    await ecrireEtat(env, st);
    const rangees = [];
    if (env.CHANNEL_ID) rangees.push([{ text: "Sur le canal", callback_data: "dest:c" }]);
    rangees.push([{ text: "Aux contacts du bot", callback_data: "dest:u" }]);
    if (env.CHANNEL_ID) rangees.push([{ text: "Canal + contacts", callback_data: "dest:b" }]);
    rangees.push([{ text: "Annuler", callback_data: "menu" }]);
    return dire(env, chat, "Où envoyer cette annonce ?", { inline_keyboard: rangees });
  }

  if (st.step === "media_img") {
    const fileId = trouverImage(m);
    if (!fileId) return dire(env, chat, "Envoie une photo, ou touche Terminé.", clavierTermine(st.id));
    const chemin = await envoyerPhoto(env, st.id, fileId);
    let total = 0;
    await modifierProduits(env, (l) => {
      const p = l.find((x) => Number(x.id) === st.id);
      if (!p) throw new Error("Produit introuvable");
      initMedias(p);
      p.medias.push({ type: "image", src: chemin });
      majCouverture(p);
      total = p.medias.length;
    }, "Photo ajoutée au produit " + st.id);
    return dire(env, chat, "Photo ajoutée (" + total + " au total). Envoie-en une autre ou touche Terminé.", clavierTermine(st.id));
  }
  if (st.step === "media_vid") {
    const nom = texte.replace(/^\/+/, "");
    if (!REGLE_VIDEO.test(nom) || nom.includes("..")) {
      return dire(env, chat, "Envoie juste le nom du fichier, qui finit par .mp4 (ou .mov, .m4v, .webm). Exemple : demo.mp4", clavierTermine(st.id));
    }
    if (!(await fichierExiste(env, nom))) {
      return dire(
        env,
        chat,
        "Je ne trouve pas « " + nom + " » dans la boutique. Vérifie que l'envoi est bien validé (Commit changes) et le nom exact, majuscules comprises. Réessaie, ou touche Terminé.",
        clavierTermine(st.id)
      );
    }
    let total = 0;
    await modifierProduits(env, (l) => {
      const p = l.find((x) => Number(x.id) === st.id);
      if (!p) throw new Error("Produit introuvable");
      initMedias(p);
      p.medias.push({ type: "video", src: nom });
      majCouverture(p);
      total = p.medias.length;
    }, "Vidéo ajoutée au produit " + st.id);
    return dire(env, chat, "Vidéo ajoutée (" + total + " au total). Elle se lancera toute seule sur la fiche produit.", clavierTermine(st.id));
  }

  if (st.step === "add_nom") {
    if (!texte) return dire(env, chat, "Envoie le nom en texte.");
    st.data.nom = texte;
    st.step = "add_opts";
    await ecrireEtat(env, st);
    return dire(env, chat, INVITES.opts);
  }
  if (st.step === "add_opts") {
    const opts = lireOptions(texte);
    if (!opts.length) return dire(env, chat, "Je n'ai pas compris. Exemple :\n20 € | 100g\n50 € | 300g");
    st.data.options = opts;
    st.step = "add_desc";
    await ecrireEtat(env, st);
    return dire(env, chat, "Description du produit ?");
  }
  if (st.step === "add_desc") {
    if (!texte) return dire(env, chat, "Envoie la description en texte.");
    st.data.description = texte;
    st.step = "add_photo";
    await ecrireEtat(env, st);
    return dire(env, chat, "Envoie la photo du produit, ou /passer pour mettre « coming soon » pour l'instant.");
  }
  if (st.step === "add_photo") {
    const fileId = trouverImage(m);
    if (!fileId && texte !== "/passer") return dire(env, chat, "Envoie une photo, ou /passer.");
    const d = st.data;
    let cree;
    await modifierProduits(env, (l) => {
      const id = l.reduce((mx, p) => Math.max(mx, Number(p.id) || 0), 0) + 1;
      cree = { id, nom: d.nom, image: IMAGE_PAR_DEFAUT, description: d.description, options: d.options };
      l.push(cree);
    }, "Ajout du produit : " + d.nom);
    if (fileId) {
      const chemin = await envoyerPhoto(env, cree.id, fileId);
      await modifierProduits(env, (l) => {
        const p = l.find((x) => Number(x.id) === cree.id);
        if (p) p.image = chemin;
      }, "Photo du produit " + cree.id);
    }
    await ecrireEtat(env, null);
    await dire(env, chat, "Produit ajouté. Il apparaît sur la boutique dans environ une minute.");
    return montrerProduit(env, chat, cree.id);
  }

  if (st.step === "edit") {
    const { id, field } = st;
    if (field === "img") {
      const fileId = trouverImage(m);
      if (!fileId) return dire(env, chat, "Envoie une photo.");
      const chemin = await envoyerPhoto(env, id, fileId);
      await modifierProduits(env, (l) => {
        const p = l.find((x) => Number(x.id) === id);
        if (!p) throw new Error("Produit introuvable");
        p.image = chemin;
      }, "Photo du produit " + id);
    } else {
      if (!texte) return dire(env, chat, "Envoie du texte.");
      let opts;
      if (field === "opts") {
        opts = lireOptions(texte);
        if (!opts.length) return dire(env, chat, "Je n'ai pas compris. Exemple :\n20 € | 100g\n50 € | 300g");
      }
      await modifierProduits(env, (l) => {
        const p = l.find((x) => Number(x.id) === id);
        if (!p) throw new Error("Produit introuvable");
        if (field === "nom") p.nom = texte;
        if (field === "desc") p.description = texte;
        if (field === "opts") {
          p.options = opts;
          delete p.prix;
        }
      }, "Modification du produit " + id);
    }
    await ecrireEtat(env, null);
    await dire(env, chat, "C'est modifié. Visible sur la boutique dans environ une minute.");
    return montrerProduit(env, chat, id);
  }
}

/* ---------- Envoi des annonces aux contacts (par lots) ---------- */

async function traiterEnvoi(env) {
  if (await env.KV.get("verrou")) return; // un autre traitement est déjà en cours
  const brut = await env.KV.get("envoi");
  if (!brut) return;
  await env.KV.put("verrou", "1", { expirationTtl: 60 });
  try {
    const job = JSON.parse(brut);
    const lot = job.cibles.slice(job.idx, job.idx + LOT);
    const bloques = [];

    for (const id of lot) {
      const r = await tg(env, "copyMessage", { chat_id: id, from_chat_id: job.from, message_id: job.msg });
      if (r.ok) job.envoyes++;
      else {
        job.echecs++;
        if (r.error_code === 403) bloques.push(id);
      }
    }
    for (const id of bloques.slice(0, 10)) await env.KV.delete("u:" + id);

    job.idx += lot.length;
    if (job.idx >= job.cibles.length) {
      await env.KV.delete("envoi");
      await dire(
        env,
        job.chat,
        "Annonce terminée : " + job.envoyes + " envoyé(s), " + job.echecs + " échec(s)."
      );
    } else {
      await env.KV.put("envoi", JSON.stringify(job));
    }
  } finally {
    await env.KV.delete("verrou");
  }
}
