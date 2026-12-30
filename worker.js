// Bot d'administration de Social Club Store (Cloudflare Worker)
// - Le propriétaire gère les produits et envoie des annonces depuis sa discussion avec le bot
// - Les clients qui écrivent au bot reçoivent les annonces (/stop pour se désabonner)
// - Codes promo : gestion depuis Telegram, vérification côté serveur via /promo

const BRANCH = "main";
const FICHIER = "products.json";
const IMAGE_PAR_DEFAUT = "coming-soon.png.PNG";
const TEXTE_BOUTON = "🛍 Ouvrir la boutique";
const TEXTE_MENU = "Boutique";
const LOT = 15;
const GH = "https://api.github.com";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/inscrire") return inscrire(req, env);
    if (url.pathname === "/acces") return acces(req, env);
    if (url.searchParams.has("avis")) return avis(req, env);
    if (url.pathname === "/promo") return promo(req, env);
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
        const acteur =
          (u.callback_query && u.callback_query.from && u.callback_query.from.id) ||
          (u.message && u.message.from && u.message.from.id);
        await tg(env, "sendMessage", {
          chat_id: Number(env.OWNER_ID),
          text:
            "Erreur : " + (e && e.message ? e.message : e) +
            (acteur && !estProprio(env, acteur) ? " (de la part de " + acteur + ")" : ""),
        });
      } catch (e2) {}
    }
    return new Response("ok");
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(traiterEnvoi(env));
  },
};

/* ---------- CORS + JSON ---------- */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type",
};

function repJson(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8" },
  });
}

/* ---------- Inscription annonces ---------- */

async function hmac(cle, donnees) {
  const k = await crypto.subtle.importKey("raw", cle, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, donnees));
}

async function verifierInitData(env, initData) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const paires = [...params.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const texte = paires.map((p) => p[0] + "=" + p[1]).join("\n");
  const enc = new TextEncoder();
  const cleSecrete = await hmac(enc.encode("WebAppData"), enc.encode(jeton(env)));
  const calc = [...(await hmac(cleSecrete, enc.encode(texte)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (calc !== hash) return null;
  const age = Date.now() / 1000 - Number(params.get("auth_date") || 0);
  if (!(age < 86400)) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    return user && user.id ? user : null;
  } catch (e) {
    return null;
  }
}

async function inscrire(req, env) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return repJson({ ok: false }, 405);
  try {
    const corps = await req.json();
    const user = await verifierInitData(env, String(corps.initData || ""));
    if (!user) return repJson({ ok: false, erreur: "signature invalide" }, 401);
    if (!corps.explicite && !user.allows_write_to_pm) return repJson({ ok: true, inscrit: false });
    if (corps.explicite) await env.KV.delete("off:" + user.id);
    if (!(await env.KV.get("off:" + user.id))) await noterContact(env, user.id, user.first_name);
    return repJson({ ok: true, inscrit: true });
  } catch (e) {
    return repJson({ ok: false, erreur: "requête invalide" }, 400);
  }
}

/* ---------- Codes promo (vérification + gestion) ---------- */

async function lirePromo(env, code) {
  const brut = await env.KV.get("promo:" + code);
  if (!brut) return null;
  try {
    return JSON.parse(brut);
  } catch (e) {
    return null;
  }
}

async function listerPromos(env) {
  const l = [];
  let cursor;
  do {
    const r = await env.KV.list({ prefix: "promo:", cursor });
    for (const k of r.keys) {
      const p = await lirePromo(env, k.name.slice(6));
      if (p) l.push({ code: k.name.slice(6), ...p });
    }
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return l;
}

async function promo(req, env) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return repJson({ ok: false }, 405);
  let corps;
  try {
    corps = await req.json();
  } catch (e) {
    return repJson({ ok: false, erreur: "requête invalide" }, 400);
  }
  const code = String(corps.code || "").trim().toUpperCase();
  const montant = Number(corps.montant) || 0;
  if (!code) return repJson({ ok: false, erreur: "Code manquant" }, 400);

  const p = await lirePromo(env, code);
  if (!p) return repJson({ ok: false, erreur: "Code inconnu" });
  if (!p.active) return repJson({ ok: false, erreur: "Code désactivé" });
  if (p.exp && Date.now() > p.exp) return repJson({ ok: false, erreur: "Code expiré" });
  if (p.max > 0 && (p.used || 0) >= p.max) return repJson({ ok: false, erreur: "Code épuisé" });

  let reduction = 0;
  if (p.type === "pct") reduction = montant * p.value / 100;
  else reduction = Math.min(p.value, montant);
  reduction = Math.round(reduction * 100) / 100;

  if (corps.commit) {
    p.used = (p.used || 0) + 1;
    await env.KV.put("promo:" + code, JSON.stringify(p));
  }
  return repJson({ ok: true, reduction, type: p.type, value: p.value, code });
}

/* ---------- Code d'accès boutique ---------- */

const MAX_ESSAIS = 5;
const JOURS_JETON = 7;
const LONGUEUR_CODE = 4;
const ENC = new TextEncoder();

function versHex(octets) {
  return [...octets].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function egal(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function cleAcces(env) {
  return ENC.encode(String(env.WEBHOOK_SECRET || "").trim());
}

async function hashCode(env, code) {
  return versHex(await hmac(cleAcces(env), ENC.encode("code:" + code)));
}

async function lireAcces(env) {
  const brut = await env.KV.get("acces");
  if (!brut) return null;
  try {
    return JSON.parse(brut);
  } catch (e) {
    return null;
  }
}

async function lireVersionAcces(env) {
  return Number(await env.KV.get("acces_v")) || 0;
}

async function definirAcces(env, h, n) {
  const v = (await lireVersionAcces(env)) + 1;
  await env.KV.put("acces", JSON.stringify({ h, n }));
  await env.KV.put("acces_v", String(v));
}

async function retirerAcces(env) {
  await env.KV.delete("acces");
  await env.KV.put("acces_v", String((await lireVersionAcces(env)) + 1));
}

async function deconnecterTous(env) {
  await env.KV.put("acces_v", String((await lireVersionAcces(env)) + 1));
}

async function creerJeton(env, v) {
  const exp = Date.now() + JOURS_JETON * 86400000;
  return exp + "." + versHex(await hmac(cleAcces(env), ENC.encode("jeton:" + v + ":" + exp)));
}

async function jetonValide(env, jeton, v) {
  const [exp, sig] = String(jeton || "").split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  return egal(sig, versHex(await hmac(cleAcces(env), ENC.encode("jeton:" + v + ":" + exp))));
}

async function acces(req, env) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const conf = await lireAcces(env);
  if (req.method === "GET") return repJson({ actif: !!conf, longueur: conf ? conf.n : 0 });
  if (req.method !== "POST") return repJson({ ok: false }, 405);
  let corps;
  try {
    corps = await req.json();
  } catch (e) {
    return repJson({ ok: false, erreur: "requête invalide" }, 400);
  }
  if (!conf) return repJson({ actif: false, ok: true });
  if (!String(env.WEBHOOK_SECRET || "").trim()) return repJson({ ok: false, erreur: "configuration" }, 500);

  const v = await lireVersionAcces(env);
  if (corps.jeton) return repJson({ actif: true, ok: await jetonValide(env, corps.jeton, v) });

  const user = corps.initData ? await verifierInitData(env, String(corps.initData)) : null;
  const idents = ["ip:" + (req.headers.get("CF-Connecting-IP") || "?")];
  if (user) idents.push("tg:" + user.id);
  let essais = 0;
  for (const i of idents) essais = Math.max(essais, Number(await env.KV.get("try:" + i)) || 0);
  if (essais >= MAX_ESSAIS) return repJson({ actif: true, ok: false, verrouille: true, minutes: 15 });

  const code = String(corps.code || "");
  if (/^\d+$/.test(code) && code.length === conf.n && egal(await hashCode(env, code), conf.h)) {
    for (const i of idents) await env.KV.delete("try:" + i);
    return repJson({ actif: true, ok: true, jeton: await creerJeton(env, v) });
  }
  const n = essais + 1;
  for (const i of idents) await env.KV.put("try:" + i, String(n), { expirationTtl: 900 });
  return repJson({ actif: true, ok: false, restant: Math.max(0, MAX_ESSAIS - n), verrouille: n >= MAX_ESSAIS, minutes: 15 });
}

async function montrerCode(env, chat) {
  const conf = await lireAcces(env);
  const texte = conf
    ? "Code d'accès à la boutique : activé (" + conf.n + " chiffres).\nChaque personne doit le saisir à l'ouverture ; son téléphone le retient " + JOURS_JETON + " jours."
    : "Code d'accès à la boutique : désactivé. La boutique est ouverte à tous.";
  const r = [[{ text: conf ? "Changer le code" : "Définir un code", callback_data: "cd:n" }]];
  if (conf) {
    r.push([{ text: "Tout le monde le ressaisit", callback_data: "cd:x" }]);
    r.push([{ text: "Désactiver le code", callback_data: "cd:o" }]);
  }
  r.push([{ text: "Menu", callback_data: "menu" }]);
  return dire(env, chat, texte, { inline_keyboard: r });
}

/* ---------- Installation ---------- */

async function installer(env, url) {
  const secret = String(env.WEBHOOK_SECRET || "").trim();
  if (!secret || url.searchParams.get("cle") !== secret) {
    return new Response("clé invalide", { status: 401 });
  }
  const rapport = {};
  try {
    await env.KV.delete("botnom");
    rapport.getMe = await tg(env, "getMe", {});
    rapport.setWebhook = await tg(env, "setWebhook", {
      url: url.origin + "/",
      secret_token: secret,
      allowed_updates: ["message", "callback_query", "my_chat_member"],
    });
    const boutique = String(env.SHOP_URL || "").trim();
    if (boutique) {
      rapport.boutonBoutique = await tg(env, "setChatMenuButton", {
        menu_button: { type: "web_app", text: TEXTE_MENU, web_app: { url: boutique } },
      });
    } else {
      rapport.boutonBoutique = "SHOP_URL manquant : bouton non réglé";
    }
    rapport.commandes = await tg(env, "setMyCommands", {
      commands: [{ command: "start", description: "Ouvrir la boutique" }],
    });
    if (env.OWNER_ID) {
      rapport.commandesProprietaire = await tg(env, "setMyCommands", {
        commands: [
          { command: "start", description: "Menu" },
          { command: "produits", description: "Mes produits" },
          { command: "annonce", description: "Envoyer une annonce" },
          { command: "contacts", description: "Mes contacts" },
          { command: "equipe", description: "Équipe et droits" },
          { command: "promos", description: "Codes promo" },
          { command: "code", description: "Code d'accès à la boutique" },
          { command: "annuler", description: "Annuler l'action en cours" },
        ],
        scope: { type: "chat", chat_id: Number(env.OWNER_ID) },
      });
    }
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

async function droitsDe(env, id) {
  if (estProprio(env, id)) return { proprio: true, p: ["produits", "annonces", "equipe", "promos"] };
  const brut = await env.KV.get("m:" + id);
  if (!brut) return null;
  try {
    const m = JSON.parse(brut);
    return { proprio: false, p: Array.isArray(m.p) ? m.p : [] };
  } catch (e) {
    return null;
  }
}

async function lireEtat(env, uid) {
  const s = await env.KV.get("etat:" + uid);
  return s ? JSON.parse(s) : null;
}

async function ecrireEtat(env, uid, etat) {
  if (etat) await env.KV.put("etat:" + uid, JSON.stringify(etat));
  else await env.KV.delete("etat:" + uid);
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

/* ---------- GitHub ---------- */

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
  if (u.callback_query) {
    const d = await droitsDe(env, u.callback_query.from.id);
    if (!d) return tg(env, "answerCallbackQuery", { callback_query_id: u.callback_query.id });
    return bouton(env, u.callback_query, d);
  }
  if (u.message && u.message.chat.type === "private" && u.message.write_access_allowed) {
    const id = u.message.from.id;
    if (!(await env.KV.get("off:" + id))) await noterContact(env, id, u.message.from && u.message.from.first_name);
    return;
  }
  if (u.message && u.message.chat.type === "private") {
    const d = await droitsDe(env, u.message.from.id);
    return d ? messageProprio(env, u.message, d) : messageClient(env, u.message);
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
  if (texte.startsWith("/start m_")) {
    const code = texte.slice(9).trim();
    const brut = code ? await env.KV.get("inv:" + code) : null;
    if (!brut) {
      return dire(env, id, "Ce lien d'invitation n'est plus valable (24 h maximum, une seule personne). Demande-en un nouveau.");
    }
    let inv = {};
    try {
      inv = JSON.parse(brut);
    } catch (e) {}
    const droits = (inv.p || []).filter((k) => DROITS[k]);
    await env.KV.delete("inv:" + code);
    const nom = (m.from && m.from.first_name) || "ID " + id;
    await ecrireMembre(env, id, { n: nom, p: droits });
    const aPrevenir = new Set([String(env.OWNER_ID)]);
    if (inv.par) aPrevenir.add(String(inv.par));
    for (const x of aPrevenir) {
      await tg(env, "sendMessage", {
        chat_id: Number(x),
        text: nom + " a rejoint l'équipe avec les droits : " + droits.map((k) => NOMS_DROITS[k]).join(", ") + ". Tu peux les changer dans Équipe et droits.",
      });
    }
    return dire(env, id, "Bienvenue dans l'équipe ! Voici ton menu :", clavierMenu(await droitsDe(env, id)));
  }
  if (texte.startsWith("/start")) {
    await env.KV.delete("off:" + id);
    await noterContact(env, id, m.from && m.from.first_name);
  } else if (!(await env.KV.get("off:" + id))) {
    await noterContact(env, id, m.from && m.from.first_name);
  }
  return dire(
    env,
    id,
    "Bienvenue sur Social Club Store. Ouvre la boutique avec le bouton ci-dessous.\n\nEnvoie /stop pour ne plus recevoir les annonces.",
    { inline_keyboard: [[{ text: "Ouvrir la boutique", web_app: { url: env.SHOP_URL } }]] }
  );
}

async function statutChat(env, c) {
  const t = c.chat.type;
  const s = c.new_chat_member.status;
  if (t === "private") {
    if (s === "kicked" || s === "left") await env.KV.delete("u:" + c.chat.id);
    return;
  }
  if (t !== "channel" && t !== "group" && t !== "supergroup") return;

  const cle = "c:" + c.chat.id;
  const titre = c.chat.title || String(c.chat.id);
  const present = s === "administrator" || (t !== "channel" && s === "member");
  if (present) {
    await env.KV.put(cle, "1", { metadata: { t: titre, ty: t } });
    const peutPublier = t !== "channel" || c.new_chat_member.can_post_messages !== false;
    await tg(env, "sendMessage", {
      chat_id: Number(env.OWNER_ID),
      text:
        "Je suis maintenant dans « " + titre + " ». " +
        (peutPublier
          ? "Tu peux y envoyer des annonces : menu → Envoyer une annonce."
          : "Attention : donne-moi le droit de publier des messages dans ce canal, sinon je ne pourrai pas y écrire."),
    });
  } else if (s === "left" || s === "kicked") {
    await env.KV.delete(cle);
    await tg(env, "sendMessage", { chat_id: Number(env.OWNER_ID), text: "Je ne suis plus dans « " + titre + " »." });
  }
}

async function listerCanaux(env) {
  const r = await env.KV.list({ prefix: "c:" });
  const l = r.keys.map((k) => ({
    id: k.name.slice(2),
    titre: (k.metadata && k.metadata.t) || k.name.slice(2),
  }));
  const fixe = String(env.CHANNEL_ID || "").trim();
  if (fixe && !l.some((x) => x.id === fixe)) l.push({ id: fixe, titre: fixe });
  return l;
}

async function noterContact(env, id, prenom) {
  const maintenant = Date.now();
  const ex = await env.KV.getWithMetadata("u:" + id);
  const meta = (ex && ex.metadata) || {};
  const nom = String(prenom || meta.n || "").slice(0, 40);
  if (ex && ex.value !== null && meta.t && maintenant - meta.t < 3600000 && meta.n === nom) return;
  await env.KV.put("u:" + id, nom, { metadata: { n: nom, d: meta.d || maintenant, t: maintenant } });
}

async function listerContacts(env) {
  const l = [];
  let cursor;
  do {
    const r = await env.KV.list({ prefix: "u:", cursor });
    for (const k of r.keys) {
      const meta = k.metadata || {};
      l.push({ id: k.name.slice(2), n: meta.n || "", t: meta.t || 0, d: meta.d || 0 });
    }
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return l;
}

async function compterCles(env, prefixe) {
  let n = 0;
  let cursor;
  do {
    const r = await env.KV.list({ prefix: prefixe, cursor });
    n += r.keys.length;
    cursor = r.list_complete ? undefined : r.cursor;
  } while (cursor);
  return n;
}

function ilYa(ms) {
  const min = Math.floor(ms / 60000);
  if (min < 1) return "à l'instant";
  if (min < 60) return "il y a " + min + " min";
  const h = Math.floor(min / 60);
  if (h < 24) return "il y a " + h + " h";
  const j = Math.floor(h / 24);
  return j === 1 ? "hier" : "il y a " + j + " j";
}

async function montrerContacts(env, chat) {
  const l = await listerContacts(env);
  const desabonnes = await compterCles(env, "off:");
  const canaux = await listerCanaux(env);
  const maintenant = Date.now();
  const actifs = (ms) => l.filter((x) => x.t && maintenant - x.t < ms).length;
  const recents = l.filter((x) => x.t).sort((a, b) => b.t - a.t).slice(0, 25);
  const lignes = recents.length
    ? "Derniers à avoir écrit au bot :\n" + recents.map((x) => "• " + (x.n || "ID " + x.id) + " — " + ilYa(maintenant - x.t)).join("\n")
    : "Personne n'a encore écrit au bot depuis cette mise à jour.";
  return dire(
    env,
    chat,
    "Contacts du bot : " + l.length + " (ils reçoivent tes annonces privées)\n" +
      "• actifs ces dernières 24 h : " + actifs(86400000) + "\n" +
      "• actifs cette semaine : " + actifs(7 * 86400000) + "\n" +
      "• désabonnés (/stop) : " + desabonnes + "\n" +
      "• canaux et groupes : " + canaux.length + "\n\n" +
      lignes +
      "\n\nTelegram ne dit pas qui est en ligne : « actif » veut dire qu'il a écrit au bot récemment.",
    {
      inline_keyboard: [
        [{ text: "Annonce privée", callback_data: "ann:m" }],
        [{ text: "Menu", callback_data: "menu" }],
      ],
    }
  );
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

/* ---------- Menu principal ---------- */

function clavierMenu(d) {
  const r = [];
  if (d.p.includes("produits")) {
    r.push([{ text: "Mes produits", callback_data: "list" }]);
    r.push([{ text: "Ajouter un produit", callback_data: "add" }]);
  }
  if (d.p.includes("annonces")) {
    r.push([
      { text: "Annonce privée", callback_data: "ann:m" },
      { text: "Annonce canal", callback_data: "ann:c" },
    ]);
    r.push([
      { text: "Mes contacts", callback_data: "ct" },
      { text: "Mes canaux", callback_data: "cx" },
    ]);
  }
  if (d.p.includes("promos")) r.push([{ text: "Codes promo", callback_data: "prl" }]);
  if (d.p.includes("equipe")) r.push([{ text: "Équipe et droits", callback_data: "eq" }]);
  if (d.proprio) r.push([{ text: "Code d'accès", callback_data: "cd" }]);
  if (!r.length) r.push([{ text: "Rafraîchir", callback_data: "menu" }]);
  return { inline_keyboard: r };
}

function montrerMenu(env, chat, d) {
  const texte = d.p.length
    ? "Que veux-tu faire ?"
    : "Tu fais partie de l'équipe, mais aucun droit ne t'a encore été donné. Demande au propriétaire.";
  return dire(env, chat, texte, clavierMenu(d));
}

async function montrerProduits(env, chat) {
  const { liste } = await chargerProduits(env);
  const rangees = liste.map((p) => [{ text: "#" + p.id + " " + p.nom, callback_data: "prod:" + p.id }]);
  rangees.push([{ text: "Ajouter un produit", callback_data: "add" }]);
  rangees.push([{ text: "Menu", callback_data: "menu" }]);
  return dire(env, chat, "Tes produits (touche-en un pour le modifier) :", { inline_keyboard: rangees });
}

async function montrerProduit(env, chat, id, d) {
  const { liste } = await chargerProduits(env);
  const p = liste.find((x) => Number(x.id) === id);
  if (!p) return dire(env, chat, "Produit introuvable.", clavierMenu(d));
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

/* ---------- Médias produit ---------- */

const REGLE_VIDEO = /^[A-Za-z0-9._\/-]+\.(mp4|mov|m4v|webm)$/i;

function listeMedias(p) {
  if (Array.isArray(p.medias)) return p.medias;
  return p.image && p.image !== IMAGE_PAR_DEFAUT ? [{ type: "image", src: p.image }] : [];
}

function initMedias(p) {
  p.medias = listeMedias(p).slice();
}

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

async function montrerMedias(env, chat, id, d) {
  const { liste } = await chargerProduits(env);
  const p = liste.find((x) => Number(x.id) === id);
  if (!p) return dire(env, chat, "Produit introuvable.", clavierMenu(d));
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

/* ---------- Équipe ---------- */

const DROIT_ACTION = {
  list: "produits", prod: "produits", add: "produits", edit: "produits", del: "produits", delok: "produits",
  media: "produits", madd: "produits", mdel: "produits", mtop: "produits",
  ann: "annonces", dest: "annonces", go: "annonces", cx: "annonces", ct: "annonces", bq: "annonces",
  eq: "equipe", eqa: "equipe", eqi: "equipe", eqm: "equipe", eqt: "equipe", eqd: "equipe", eqk: "equipe",
  prl: "promos", prn: "promos", prv: "promos", prt: "promos", prd: "promos", prb: "promos", pre: "promos", prm: "promos",
};

const DROITS = {
  produits: "ajouter, modifier, supprimer des produits, photos et vidéos",
  annonces: "envoyer des annonces sur les canaux et aux contacts",
  equipe: "ajouter des personnes à l'équipe et gérer leurs droits (jamais plus que les siens)",
  promos: "créer et gérer les codes promotionnels",
};
const NOMS_DROITS = { produits: "Produits", annonces: "Annonces", equipe: "Équipe", promos: "Codes promo" };

function peutGerer(d, cible) {
  return d.proprio || cible.p.every((k) => d.p.includes(k));
}

function refusEquipe(env, chat) {
  return dire(env, chat, "Tu ne peux pas modifier cette personne ni ce droit : tu ne peux gérer que des gens qui n'ont pas plus de droits que toi, et tu ne peux donner que tes propres droits.", {
    inline_keyboard: [[{ text: "Équipe", callback_data: "eq" }]],
  });
}

async function listerMembres(env) {
  const r = await env.KV.list({ prefix: "m:" });
  return r.keys.map((k) => ({
    id: k.name.slice(2),
    n: (k.metadata && k.metadata.n) || "ID " + k.name.slice(2),
    p: (k.metadata && k.metadata.p) || [],
  }));
}

async function lireMembre(env, id) {
  const b = await env.KV.get("m:" + id);
  return b ? JSON.parse(b) : null;
}

async function ecrireMembre(env, id, m) {
  await env.KV.put("m:" + id, JSON.stringify(m), { metadata: { n: m.n, p: m.p } });
}

async function montrerEquipe(env, chat) {
  const l = await listerMembres(env);
  const lignes = l.length
    ? l.map((x) => "• " + x.n + " : " + (x.p.length ? x.p.map((k) => NOMS_DROITS[k]).join(", ") : "aucun droit")).join("\n")
    : "Personne pour l'instant.";
  const rangees = l.map((x) => [{ text: x.n, callback_data: "eqm:" + x.id }]);
  rangees.push([{ text: "Ajouter quelqu'un", callback_data: "eqa" }]);
  rangees.push([{ text: "Menu", callback_data: "menu" }]);
  return dire(env, chat, "Équipe (le propriétaire a tous les droits) :\n\n" + lignes, { inline_keyboard: rangees });
}

async function montrerMembre(env, chat, id, d) {
  const m = await lireMembre(env, id);
  if (!m) return dire(env, chat, "Cette personne n'est plus dans l'équipe.", { inline_keyboard: [[{ text: "Équipe", callback_data: "eq" }]] });
  if (d && !d.proprio && (String(id) === String(chat) || !peutGerer(d, m))) return refusEquipe(env, chat);
  const cles = Object.keys(DROITS).filter((k) => !d || d.proprio || d.p.includes(k));
  const rangees = cles.map((k) => [
    { text: (m.p.includes(k) ? "✅ " : "⬜ ") + NOMS_DROITS[k], callback_data: "eqt:" + id + ":" + k },
  ]);
  rangees.push([{ text: "Retirer de l'équipe", callback_data: "eqd:" + id }]);
  rangees.push([{ text: "Retour", callback_data: "eq" }]);
  return dire(
    env,
    chat,
    m.n + "\nTouche un droit pour l'activer ou le retirer :\n\n" +
      cles.map((k) => "• " + NOMS_DROITS[k] + " : " + DROITS[k]).join("\n"),
    { inline_keyboard: rangees }
  );
}

async function montrerCanaux(env, chat) {
  const l = await listerCanaux(env);
  const texte = l.length
    ? "Canaux et groupes où je peux publier :\n\n" + l.map((x) => "• " + x.titre).join("\n")
    : "Je ne suis dans aucun canal pour l'instant.";
  return dire(
    env,
    chat,
    texte +
      "\n\nPour en ajouter un : dans ton canal, Administrateurs → Ajouter un administrateur → choisis le bot, avec le droit de publier des messages. Je le détecte tout seul.",
    { inline_keyboard: [[{ text: "Menu", callback_data: "menu" }]] }
  );
}

/* ---------- Codes promo : UI bot ---------- */

function formatPromo(code, p) {
  const v = p.type === "pct" ? p.value + "%" : p.value + "€";
  const exp = p.exp ? new Date(p.exp).toLocaleDateString("fr-FR") : "jamais";
  const max = p.max > 0 ? (p.used || 0) + "/" + p.max : (p.used || 0) + "/∞";
  return `${p.active ? "✅" : "⛔"} ${code} — −${v}\n   Expire : ${exp} · Utilisations : ${max}`;
}

async function montrerPromos(env, chat) {
  const l = await listerPromos(env);
  const texte = l.length ? l.map((x) => formatPromo(x.code, x)).join("\n\n") : "Aucun code promo.";
  const rangees = l.map((x) => [{ text: (x.active ? "✅ " : "⛔ ") + x.code, callback_data: "prv:" + x.code }]);
  rangees.push([{ text: "➕ Créer un code", callback_data: "prn" }]);
  rangees.push([{ text: "Menu", callback_data: "menu" }]);
  return dire(env, chat, "Codes promo :\n\n" + texte, { inline_keyboard: rangees });
}

async function montrerPromo(env, chat, code) {
  const p = await lirePromo(env, code);
  if (!p) return dire(env, chat, "Code introuvable.");
  return dire(env, chat, formatPromo(code, p), {
    inline_keyboard: [
      [{ text: p.active ? "Désactiver" : "Activer", callback_data: "prt:" + code }, { text: "Valeur", callback_data: "prb:" + code }],
      [{ text: "Expiration", callback_data: "pre:" + code }, { text: "Max utilisations", callback_data: "prm:" + code }],
      [{ text: "🗑 Supprimer", callback_data: "prd:" + code }],
      [{ text: "Retour", callback_data: "prl" }],
    ],
  });
}

/* ---------- Boutons ---------- */

async function bouton(env, q, d) {
  await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
  if (!q.message) return;
  const chat = q.message.chat.id;
  const [a, b, c] = (q.data || "").split(":");

  const besoin = DROIT_ACTION[a];
  if (besoin && !d.p.includes(besoin)) {
    return dire(env, chat, "Tu n'as pas ce droit.", clavierMenu(d));
  }

  if (a === "cd") {
    if (!d.proprio) return dire(env, chat, "Réservé au propriétaire.", clavierMenu(d));
    if (b === "n") {
      await ecrireEtat(env, chat, { step: "code_new" });
      return dire(env, chat, "Envoie le nouveau code : " + LONGUEUR_CODE + " chiffres, rien d'autre. Je supprime ton message juste après.\n(/annuler pour arrêter)");
    }
    if (b === "x") {
      await deconnecterTous(env);
      return dire(env, chat, "Fait : tout le monde devra ressaisir le code à la prochaine ouverture.", {
        inline_keyboard: [[{ text: "Code d'accès", callback_data: "cd" }]],
      });
    }
    if (b === "o") {
      return dire(env, chat, "Désactiver le code ? La boutique sera ouverte à tout le monde.", {
        inline_keyboard: [
          [{ text: "Oui, désactiver", callback_data: "cd:oo" }],
          [{ text: "Non", callback_data: "cd" }],
        ],
      });
    }
    if (b === "oo") {
      await retirerAcces(env);
      return dire(env, chat, "Code désactivé : la boutique est ouverte à tous.", {
        inline_keyboard: [[{ text: "Code d'accès", callback_data: "cd" }]],
      });
    }
    return montrerCode(env, chat);
  }

  if (a === "menu") {
    await ecrireEtat(env, chat, null);
    return montrerMenu(env, chat, d);
  }
  if (a === "list") return montrerProduits(env, chat);
  if (a === "prod") return montrerProduit(env, chat, Number(b), d);

  if (a === "add") {
    await ecrireEtat(env, chat, { step: "add_nom", data: {} });
    return dire(env, chat, "Nom du produit ?\n(/annuler pour arrêter)");
  }
  if (a === "media") {
    await ecrireEtat(env, chat, null);
    return montrerMedias(env, chat, Number(b), d);
  }
  if (a === "madd") {
    const id = Number(b);
    if (c === "img") {
      await ecrireEtat(env, chat, { step: "media_img", id });
      return dire(env, chat, "Envoie la photo (tu peux en envoyer plusieurs à la suite).\n(/annuler pour arrêter)", clavierTermine(id));
    }
    if (c === "vid") {
      await ecrireEtat(env, chat, { step: "media_vid", id });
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
    return montrerMedias(env, chat, id, d);
  }
  if (a === "edit") {
    if (c === "img") return montrerMedias(env, chat, Number(b), d);
    if (!INVITES[c]) return;
    await ecrireEtat(env, chat, { step: "edit", id: Number(b), field: c });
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
    return dire(env, chat, "Produit supprimé. Il disparaît de la boutique dans environ une minute.", clavierMenu(d));
  }

  if (a === "cx") return montrerCanaux(env, chat);

  if (a === "eq") {
    await ecrireEtat(env, chat, null);
    return montrerEquipe(env, chat);
  }
  if (a === "eqa") {
    await ecrireEtat(env, chat, { step: "eq_id" });
    return dire(
      env,
      chat,
      "Le plus simple : crée un lien d'invitation et envoie-le à la personne (elle l'ouvre et appuie sur Démarrer).\n\nSinon, avec quelqu'un qui a déjà démarré ce bot : transfère-moi un de ses messages, partage son contact, ou envoie son ID Telegram (@userinfobot).\n(/annuler pour arrêter)",
      {
        inline_keyboard: [
          [{ text: "Créer un lien d'invitation", callback_data: "eqi" }],
          [{ text: "Retour", callback_data: "eq" }],
        ],
      }
    );
  }
  if (a === "eqi") {
    const LETTRES = { p: "produits", a: "annonces", e: "equipe" };
    const permis = (lettres) => [...lettres].every((x) => LETTRES[x] && (d.proprio || d.p.includes(LETTRES[x])));
    if (!b) {
      const choix = [
        ["p", "Produits"],
        ["a", "Annonces"],
        ["pa", "Produits + annonces"],
        ["pae", "Tout, y compris Équipe (peut ajouter des gens)"],
      ].filter(([l]) => permis(l));
      if (!choix.length) return dire(env, chat, "Tu n'as aucun droit à transmettre.");
      return dire(env, chat, "Quels droits donner à cette personne ?", {
        inline_keyboard: choix.map(([l, t]) => [{ text: t, callback_data: "eqi:" + l }]).concat([[{ text: "Retour", callback_data: "eq" }]]),
      });
    }
    if (!b || !permis(b)) return refusEquipe(env, chat);
    const droits = [...b].map((x) => LETTRES[x]);
    const code = [...crypto.getRandomValues(new Uint8Array(8))].map((x) => x.toString(16).padStart(2, "0")).join("");
    await env.KV.put("inv:" + code, JSON.stringify({ p: droits, par: chat }), { expirationTtl: 86400 });
    const moi = await tg(env, "getMe", {});
    const nomBot = moi && moi.result && moi.result.username;
    if (!nomBot) {
      await env.KV.delete("inv:" + code);
      return dire(env, chat, "Je n'arrive pas à lire le nom de mon bot, réessaie dans un instant.");
    }
    return dire(
      env,
      chat,
      "Lien d'invitation (droits : " + droits.map((k) => NOMS_DROITS[k]).join(" + ") + "). Valable 24 h, pour une seule personne :\n\n" +
        "https://t.me/" + nomBot + "?start=m_" + code + "\n\nEnvoie-le à la personne : en l'ouvrant puis en appuyant sur Démarrer, elle rejoint l'équipe.",
      { inline_keyboard: [[{ text: "Équipe", callback_data: "eq" }]] }
    );
  }
  if (a === "eqm") return montrerMembre(env, chat, b, d);
  if (a === "eqt") {
    if (!DROITS[c]) return;
    const mb = await lireMembre(env, b);
    if (!mb) return montrerMembre(env, chat, b, d);
    if (!d.proprio && (String(b) === String(chat) || !peutGerer(d, mb) || !d.p.includes(c))) return refusEquipe(env, chat);
    const avait = mb.p.length > 0;
    mb.p = mb.p.includes(c) ? mb.p.filter((x) => x !== c) : mb.p.concat(c);
    await ecrireMembre(env, b, mb);
    if (!avait && mb.p.length) {
      await dire(env, Number(b), "Tu as maintenant accès à la gestion de la boutique. Envoie /start ici pour ouvrir le menu.");
    }
    return montrerMembre(env, chat, b, d);
  }
  if (a === "eqd" || a === "eqk") {
    const mb = await lireMembre(env, b);
    if (!mb) return montrerEquipe(env, chat);
    if (!d.proprio && (String(b) === String(chat) || !peutGerer(d, mb))) return refusEquipe(env, chat);
    if (a === "eqd") {
      return dire(env, chat, "Retirer cette personne de l'équipe ?", {
        inline_keyboard: [
          [{ text: "Oui, retirer", callback_data: "eqk:" + b }],
          [{ text: "Non", callback_data: "eqm:" + b }],
        ],
      });
    }
    await env.KV.delete("m:" + b);
    await env.KV.delete("etat:" + b);
    return montrerEquipe(env, chat);
  }

  // Codes promo
  if (a === "prl") return montrerPromos(env, chat);
  if (a === "prn") {
    await ecrireEtat(env, chat, { step: "promo_code" });
    return dire(env, chat, "Envoie le code promo (ex : BIENVENUE10).\n(/annuler pour arrêter)");
  }
  if (a === "prv") return montrerPromo(env, chat, b);
  if (a === "prt") {
    const p = await lirePromo(env, b);
    if (!p) return dire(env, chat, "Code introuvable.");
    p.active = !p.active;
    await env.KV.put("promo:" + b, JSON.stringify(p));
    return montrerPromo(env, chat, b);
  }
  if (a === "prd") {
    await env.KV.delete("promo:" + b);
    return montrerPromos(env, chat);
  }
  if (a === "prb") {
    await ecrireEtat(env, chat, { step: "promo_value", code: b });
    return dire(env, chat, "Nouvelle valeur ? Envoie « 10% » ou « 5€ ».");
  }
  if (a === "pre") {
    await ecrireEtat(env, chat, { step: "promo_exp", code: b });
    return dire(env, chat, "Dans combien de jours expire ce code ? (0 = jamais)");
  }
  if (a === "prm") {
    await ecrireEtat(env, chat, { step: "promo_max", code: b });
    return dire(env, chat, "Nombre maximal d'utilisations ? (0 = illimité)");
  }

  if (a === "ann") return lancerAnnonce(env, chat, b);
  if (a === "ct") return montrerContacts(env, chat);

  if (a === "bq") {
    const st = await lireEtat(env, chat);
    if (!st || st.step !== "ann_ok") return;
    st.data.bouton = !st.data.bouton;
    await ecrireEtat(env, chat, st);
    if (q.message && q.message.message_id) {
      await tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: q.message.message_id, reply_markup: clavierRecap(st.data) });
    }
    return;
  }

  if (a === "dest") {
    const st = await lireEtat(env, chat);
    if (!st || st.step !== "ann_dest") return;
    st.data.dest = b;
    st.data.cid = c || "";
    st.step = "ann_ok";
    await ecrireEtat(env, chat, st);
    return recapAnnonce(env, chat, st.data);
  }

  if (a === "go") {
    const st = await lireEtat(env, chat);
    if (!st || st.step !== "ann_ok") return;
    const { from, msg, dest, cid, bouton: avecBouton } = st.data;
    await ecrireEtat(env, chat, null);
    const rapport = [];

    let nbCanaux = 0;
    if (dest === "c" || dest === "k" || dest === "b") {
      const canaux = await listerCanaux(env);
      const cibles = dest === "c" ? canaux.filter((x) => String(x.id) === String(cid)) : canaux;
      nbCanaux = cibles.length;
      if (!cibles.length) rapport.push("Aucun canal trouvé.");
      const lien = avecBouton && cibles.length ? await lienBoutiqueCanal(env) : null;
      for (const x of cibles) {
        const corps = { chat_id: x.id, from_chat_id: from, message_id: msg };
        if (lien) corps.reply_markup = { inline_keyboard: [[{ text: TEXTE_BOUTON, url: lien }]] };
        const r = await tg(env, "copyMessage", corps);
        if (r.ok) {
          rapport.push("« " + x.titre + " » : envoyé");
          continue;
        }
        const desc = r.description || "erreur";
        if (/chat not found|kicked|not a member/i.test(desc)) {
          await env.KV.delete("c:" + x.id);
          rapport.push("« " + x.titre + " » : je n'y suis pas (ou plus). Ajoute-moi comme administrateur de ce canal, avec le droit de publier : je le retiendrai tout seul.");
        } else if (/rights|forbidden|write/i.test(desc)) {
          rapport.push("« " + x.titre + " » : je n'ai pas le droit d'y publier. Donne-moi le droit « Publier des messages » (Administrateurs → mon bot).");
        } else {
          rapport.push("« " + x.titre + " » : échec (" + desc + ")");
        }
      }
    }

    if (dest === "u" || dest === "b") {
      if (await env.KV.get("envoi")) {
        rapport.push("Contacts : un envoi est déjà en cours, réessaie plus tard");
      } else {
        const cibles = await listerClients(env);
        if (!cibles.length) {
          rapport.push("Contacts : personne n'a activé les annonces pour l'instant");
        } else {
          await env.KV.put("envoi", JSON.stringify({ from, msg, cibles, idx: 0, envoyes: 0, echecs: 0, chat, bouton: !!avecBouton }));
          rapport.push("Contacts : envoi lancé vers " + cibles.length + " personne(s)");
        }
      }
    }
    await dire(env, chat, rapport.join("\n"), clavierMenu(d));
    if (nbCanaux <= 5) return traiterEnvoi(env);
  }
}

/* ---------- Lien boutique depuis canal ---------- */

async function lienBoutiqueCanal(env) {
  if (env.LIEN_BOUTIQUE) return String(env.LIEN_BOUTIQUE).trim();
  let nom = await env.KV.get("botnom");
  if (!nom) {
    const r = await tg(env, "getMe", {});
    nom = r && r.result && r.result.username;
    if (nom) await env.KV.put("botnom", nom, { expirationTtl: 86400 });
  }
  return nom ? "https://t.me/" + nom + "?startapp" : null;
}

/* ---------- Annonces ---------- */

function clavierRecap(data) {
  return {
    inline_keyboard: [
      [{ text: "Envoyer", callback_data: "go" }],
      [{ text: (data.bouton ? "✅" : "⬜") + " Bouton « Ouvrir la boutique » sous le message", callback_data: "bq" }],
      [{ text: "Annuler", callback_data: "menu" }],
    ],
  };
}

function choixAnnonce(env, chat) {
  return dire(env, chat, "Quelle annonce veux-tu envoyer ?", {
    inline_keyboard: [
      [{ text: "Annonce privée (aux contacts)", callback_data: "ann:m" }],
      [{ text: "Annonce canal (canaux et groupes)", callback_data: "ann:c" }],
      [{ text: "Menu", callback_data: "menu" }],
    ],
  });
}

async function lancerAnnonce(env, chat, mode) {
  if (mode !== "m" && mode !== "c") return choixAnnonce(env, chat);
  if (mode === "c" && !(await listerCanaux(env)).length) {
    return dire(
      env,
      chat,
      "Je ne suis dans aucun canal ni groupe pour l'instant. Ajoute-moi comme administrateur de ton canal (avec le droit de publier), je le détecte tout seul.",
      { inline_keyboard: [[{ text: "Menu", callback_data: "menu" }]] }
    );
  }
  await ecrireEtat(env, chat, { step: "ann_msg", data: { mode } });
  const intro =
    mode === "m"
      ? "Annonce privée : elle partira en message privé à tes contacts (" + (await listerClients(env)).length + " personne(s) pour l'instant)."
      : "Annonce canal : elle sera publiée dans ton canal ou ton groupe.";
  return dire(env, chat, intro + "\n\nEnvoie le message (texte, ou photo avec légende). Je le copierai tel quel.\n(/annuler pour arrêter)");
}

async function recapAnnonce(env, chat, data) {
  const canaux = data.dest === "u" ? [] : await listerCanaux(env);
  const nbContacts = data.dest === "u" || data.dest === "b" ? (await listerClients(env)).length : 0;
  let cible;
  if (data.dest === "u") {
    cible = nbContacts + " contact(s) en message privé" + (nbContacts ? "" : " (personne n'a encore démarré le bot)");
  } else if (data.dest === "c") {
    const x = canaux.find((k) => String(k.id) === String(data.cid));
    cible = "le canal « " + (x ? x.titre : data.cid) + " »";
  } else if (data.dest === "k") {
    cible = "tes " + canaux.length + " canaux et groupes";
  } else {
    cible = "tes " + canaux.length + " canaux et " + nbContacts + " contact(s)";
  }
  return dire(env, chat, "Envoyer l'annonce à : " + cible + " ?", clavierRecap(data));
}

/* ---------- Messages proprio ---------- */

async function messageProprio(env, m, d) {
  const chat = m.chat.id;
  const texte = (m.text || "").trim();

  if (texte === "/annuler") {
    await ecrireEtat(env, chat, null);
    return dire(env, chat, "Annulé.", clavierMenu(d));
  }
  if (texte === "/start" || texte === "/menu") {
    await ecrireEtat(env, chat, null);
    return montrerMenu(env, chat, d);
  }
  const refus = () => dire(env, chat, "Tu n'as pas ce droit.", clavierMenu(d));
  if (texte === "/produits") return d.p.includes("produits") ? montrerProduits(env, chat) : refus();
  if (texte === "/annonce") return d.p.includes("annonces") ? lancerAnnonce(env, chat) : refus();
  if (texte === "/contacts") return d.p.includes("annonces") ? montrerContacts(env, chat) : refus();
  if (texte === "/promos") return d.p.includes("promos") ? montrerPromos(env, chat) : refus();
  if (texte === "/equipe") return d.p.includes("equipe") ? montrerEquipe(env, chat) : refus();
  if (texte === "/code") return d.proprio ? montrerCode(env, chat) : dire(env, chat, "Réservé au propriétaire.", clavierMenu(d));

  const st = await lireEtat(env, chat);
  if (!st) return montrerMenu(env, chat, d);

  const droitEtape = st.step.startsWith("ann_") ? "annonces"
    : st.step.startsWith("eq_") ? "equipe"
    : st.step.startsWith("promo_") ? "promos"
    : "produits";
  if (st.step.startsWith("code_") ? !d.proprio : !d.p.includes(droitEtape)) {
    await ecrireEtat(env, chat, null);
    return dire(env, chat, "Tu n'as plus ce droit.", clavierMenu(d));
  }

  if (st.step === "code_new" || st.step === "code_conf") {
    try {
      await tg(env, "deleteMessage", { chat_id: chat, message_id: m.message_id });
    } catch (e) {}
    if (st.step === "code_new") {
      if (!new RegExp("^\\d{" + LONGUEUR_CODE + "}$").test(texte)) {
        return dire(env, chat, "Le code doit faire " + LONGUEUR_CODE + " chiffres, rien d'autre. Réessaie.");
      }
      await ecrireEtat(env, chat, { step: "code_conf", data: { h: await hashCode(env, texte), n: texte.length } });
      return dire(env, chat, "Renvoie le même code pour confirmer.\n(/annuler pour arrêter)");
    }
    if (!egal(await hashCode(env, texte), st.data.h)) {
      await ecrireEtat(env, chat, { step: "code_new" });
      return dire(env, chat, "Les deux codes sont différents. On recommence : envoie le nouveau code.");
    }
    await definirAcces(env, st.data.h, st.data.n);
    await ecrireEtat(env, chat, null);
    return dire(env, chat, "Code mis à jour (" + st.data.n + " chiffres). Tout le monde devra le ressaisir. Pense à le donner à tes clients.", clavierMenu(d));
  }

  if (st.step === "eq_id") {
    const f = m.forward_origin && m.forward_origin.type === "user" ? m.forward_origin.sender_user : m.forward_from || null;
    let id = null;
    let nom = "";
    if (f && f.id) {
      id = f.id;
      nom = f.first_name || "";
    } else if (m.contact && m.contact.user_id) {
      id = m.contact.user_id;
      nom = m.contact.first_name || "";
    } else if (/^\d{5,15}$/.test(texte)) {
      id = Number(texte);
    }
    if (!id) {
      return dire(
        env,
        chat,
        m.forward_origin && m.forward_origin.type === "hidden_user"
          ? "Cette personne cache son profil, je ne peux pas lire son ID. Demande-lui son ID (via @userinfobot) et envoie-le moi."
          : "Je n'ai pas trouvé son ID. Transfère-moi un de ses messages, partage son contact, ou envoie son ID (des chiffres)."
      );
    }
    if (estProprio(env, id)) return dire(env, chat, "Toi, tu as déjà tous les droits.");
    await ecrireEtat(env, chat, null);
    if (!(await lireMembre(env, id))) await ecrireMembre(env, id, { n: nom || "ID " + id, p: [] });
    return montrerMembre(env, chat, id, d);
  }

  if (st.step === "ann_msg") {
    const mode = (st.data && st.data.mode) || "m";
    st.data = { from: chat, msg: m.message_id, mode, bouton: true };
    if (mode === "m") {
      st.data.dest = "u";
      st.step = "ann_ok";
      await ecrireEtat(env, chat, st);
      return recapAnnonce(env, chat, st.data);
    }
    st.step = "ann_dest";
    await ecrireEtat(env, chat, st);
    const canaux = await listerCanaux(env);
    if (!canaux.length) {
      await ecrireEtat(env, chat, null);
      return dire(env, chat, "Je ne suis plus dans aucun canal ni groupe.", clavierMenu(d));
    }
    const rangees = canaux.map((x) => [{ text: "Sur « " + x.titre + " »", callback_data: "dest:c:" + x.id }]);
    if (canaux.length > 1) rangees.push([{ text: "Tous les canaux (" + canaux.length + ")", callback_data: "dest:k" }]);
    rangees.push([{ text: "Annuler", callback_data: "menu" }]);
    return dire(env, chat, "Dans quel canal publier cette annonce ?", { inline_keyboard: rangees });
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

  // Codes promo (étapes message)
  if (st.step === "promo_code") {
    const code = texte.toUpperCase().replace(/[^A-Z0-9_-]/g, "");
    if (!code || code.length < 3) return dire(env, chat, "Code invalide (3+ caractères alphanumériques).");
    if (await lirePromo(env, code)) return dire(env, chat, "Ce code existe déjà.");
    await env.KV.put("promo:" + code, JSON.stringify({ type: "pct", value: 10, exp: 0, max: 0, used: 0, active: true }));
    await ecrireEtat(env, chat, null);
    await dire(env, chat, "Code « " + code + " » créé (par défaut : −10%, sans expiration, illimité).");
    return montrerPromo(env, chat, code);
  }
  if (st.step === "promo_value") {
    const mm = texte.match(/^(\d+([.,]\d+)?)\s*(%|€|e)?$/i);
    if (!mm) return dire(env, chat, "Format : « 10% » ou « 5€ ».");
    const val = parseFloat(mm[1].replace(",", "."));
    const type = mm[3] === "%" ? "pct" : "fix";
    const p = await lirePromo(env, st.code);
    if (!p) return dire(env, chat, "Code introuvable.");
    p.type = type;
    p.value = val;
    await env.KV.put("promo:" + st.code, JSON.stringify(p));
    await ecrireEtat(env, chat, null);
    return montrerPromo(env, chat, st.code);
  }
  if (st.step === "promo_exp") {
    const jours = Number(texte);
    if (!(jours >= 0)) return dire(env, chat, "Envoie un nombre de jours (0 = jamais).");
    const p = await lirePromo(env, st.code);
    if (!p) return dire(env, chat, "Code introuvable.");
    p.exp = jours > 0 ? Date.now() + jours * 86400000 : 0;
    await env.KV.put("promo:" + st.code, JSON.stringify(p));
    await ecrireEtat(env, chat, null);
    return montrerPromo(env, chat, st.code);
  }
  if (st.step === "promo_max") {
    const n = Number(texte);
    if (!(n >= 0)) return dire(env, chat, "Envoie un nombre (0 = illimité).");
    const p = await lirePromo(env, st.code);
    if (!p) return dire(env, chat, "Code introuvable.");
    p.max = n;
    await env.KV.put("promo:" + st.code, JSON.stringify(p));
    await ecrireEtat(env, chat, null);
    return montrerPromo(env, chat, st.code);
  }

  if (st.step === "add_nom") {
    if (!texte) return dire(env, chat, "Envoie le nom en texte.");
    st.data.nom = texte;
    st.step = "add_opts";
    await ecrireEtat(env, chat, st);
    return dire(env, chat, INVITES.opts);
  }
  if (st.step === "add_opts") {
    const opts = lireOptions(texte);
    if (!opts.length) return dire(env, chat, "Je n'ai pas compris. Exemple :\n20 € | 100g\n50 € | 300g");
    st.data.options = opts;
    st.step = "add_desc";
    await ecrireEtat(env, chat, st);
    return dire(env, chat, "Description du produit ?");
  }
  if (st.step === "add_desc") {
    if (!texte) return dire(env, chat, "Envoie la description en texte.");
    st.data.description = texte;
    st.step = "add_photo";
    await ecrireEtat(env, chat, st);
    return dire(env, chat, "Envoie la photo du produit, ou /passer pour mettre « coming soon » pour l'instant.");
  }
  if (st.step === "add_photo") {
    const fileId = trouverImage(m);
    if (!fileId && texte !== "/passer") return dire(env, chat, "Envoie une photo, ou /passer.");
    const dd = st.data;
    let cree;
    await modifierProduits(env, (l) => {
      const id = l.reduce((mx, p) => Math.max(mx, Number(p.id) || 0), 0) + 1;
      cree = { id, nom: dd.nom, image: IMAGE_PAR_DEFAUT, description: dd.description, options: dd.options };
      l.push(cree);
    }, "Ajout du produit : " + dd.nom);
    if (fileId) {
      const chemin = await envoyerPhoto(env, cree.id, fileId);
      await modifierProduits(env, (l) => {
        const p = l.find((x) => Number(x.id) === cree.id);
        if (p) p.image = chemin;
      }, "Photo du produit " + cree.id);
    }
    await ecrireEtat(env, chat, null);
    await dire(env, chat, "Produit ajouté. Il apparaît sur la boutique dans environ une minute.");
    return montrerProduit(env, chat, cree.id, d);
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
    await ecrireEtat(env, chat, null);
    await dire(env, chat, "C'est modifié. Visible sur la boutique dans environ une minute.");
    return montrerProduit(env, chat, id, d);
  }
}

/* ---------- Envoi annonces (par lots) ---------- */

async function traiterEnvoi(env) {
  if (await env.KV.get("verrou")) return;
  const brut = await env.KV.get("envoi");
  if (!brut) return;
  await env.KV.put("verrou", "1", { expirationTtl: 60 });
  try {
    const job = JSON.parse(brut);
    const lot = job.cibles.slice(job.idx, job.idx + LOT);
    const bloques = [];

    const marque = job.bouton && env.SHOP_URL ? { inline_keyboard: [[{ text: TEXTE_BOUTON, web_app: { url: env.SHOP_URL } }]] } : null;
    for (const id of lot) {
      const corps = { chat_id: id, from_chat_id: job.from, message_id: job.msg };
      if (marque) corps.reply_markup = marque;
      const r = await tg(env, "copyMessage", corps);
      if (r.ok) job.envoyes++;
      else {
        job.echecs++;
        if (r.error_code === 403) bloques.push(id);
      }
    }
    for (const id of bloques.slice(0, 5)) await env.KV.delete("u:" + id);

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


/* ---------- Avis produits ---------- */

async function avis(req, env) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  if (req.method === "GET") {
    const pid = Number(new URL(req.url).searchParams.get("id")) || 0;
    const r = await env.KV.list({ prefix: "avis:" + pid + ":" });
    const liste = r.keys.map((k) => k.metadata).filter(Boolean).sort((a, b) => b.d - a.d).slice(0, 50);
    return repJson({ ok: true, liste });
  }
  if (req.method !== "POST") return repJson({ ok: false }, 405);

  let corps;
  try {
    corps = await req.json();
  } catch (e) {
    return repJson({ ok: false, erreur: "requête invalide" }, 400);
  }
  const user = await verifierInitData(env, String(corps.initData || ""));
  if (!user) return repJson({ ok: false, erreur: "Rouvre la boutique depuis le bot." }, 401);

  const pid = Number(corps.id) || 0;
  const note = Number(corps.note);
  const texte = String(corps.texte || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!pid || !Number.isInteger(note) || note < 1 || note > 5) return repJson({ ok: false, erreur: "Choisis une note." });

  const unAvis = { n: String(user.first_name || "Client").slice(0, 30), s: note, c: texte, d: Date.now() };
  await env.KV.put("avis:" + pid + ":" + user.id, "1", { metadata: unAvis });
  try {
    await dire(env, Number(env.OWNER_ID), "Nouvel avis (produit #" + pid + ")\n" + unAvis.n + " : " + "⭐".repeat(note) + "\n" + texte, {
      inline_keyboard: [[{ text: "Supprimer cet avis", callback_data: "avd:" + pid + ":" + user.id }]],
    });
  } catch (e) {}
  return repJson({ ok: true, avis: unAvis });
}

async function supprimerAvis(env, chat, pid, uid, d) {
  if (!d.p.includes("produits")) return dire(env, chat, "Tu n'as pas ce droit.", clavierMenu(d));
  await env.KV.delete("avis:" + pid + ":" + uid);
  return dire(env, chat, "Avis supprimé.");
}


/* ---------- Fond de la boutique (/fond) ---------- */
const promoSansFond = promo;
promo = async function (req, env) {
  if (!new URL(req.url).searchParams.has("fond")) return promoSansFond(req, env);
  const r = await env.KV.getWithMetadata("fond", "arrayBuffer");
  if (!r.value) return new Response("aucun fond", { status: 404 });
  return new Response(r.value, {
    headers: { "content-type": (r.metadata && r.metadata.type) || "image/jpeg", "cache-control": "no-store" },
  });
};

const messageSansFond = messageProprio;
messageProprio = async function (env, m, d) {
  const chat = m.chat.id;
  const texte = (m.text || "").trim();

  if (texte === "/fond") {
    if (!d.proprio) return dire(env, chat, "Réservé au propriétaire.");
    await ecrireEtat(env, chat, { step: "fond" });
    return dire(env, chat, "Envoie la photo du nouveau fond.\n/fondoff pour remettre le fond d'origine, /annuler pour arrêter.");
  }
  if (texte === "/fondoff" && d.proprio) {
    await env.KV.delete("fond");
    await ecrireEtat(env, chat, null);
    return dire(env, chat, "Fond d'origine remis.");
  }

  const st = await lireEtat(env, chat);
  if (!st || st.step !== "fond" || !d.proprio || texte.startsWith("/")) return messageSansFond(env, m, d);

  const fileId = trouverImage(m);
  if (!fileId) return dire(env, chat, "Envoie une photo, ou /annuler.");
  const info = await tg(env, "getFile", { file_id: fileId });
  if (!info.ok) return dire(env, chat, "Photo illisible, réessaie avec une plus petite.");
  const res = await fetch("https://api.telegram.org/file/bot" + jeton(env) + "/" + info.result.file_path);
  if (!res.ok) return dire(env, chat, "Téléchargement impossible, réessaie.");
  const type = info.result.file_path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  await env.KV.put("fond", await res.arrayBuffer(), { metadata: { type } });
  await ecrireEtat(env, chat, null);
  return dire(env, chat, "Fond changé. Rouvre la boutique dans une minute.");
};


/* ---------- Contacts détaillés ---------- */
montrerContacts = async function (env, chat) {
  const tous = await listerContacts(env);
  const recents = tous.sort((a, b) => b.t - a.t).slice(0, 20);
  const lignes = [];
  for (const x of recents) {
    const r = await tg(env, "getChat", { chat_id: Number(x.id) });
    const c = (r && r.ok && r.result) || {};
    const nom = [c.first_name || x.n, c.last_name].filter(Boolean).join(" ") || "Sans nom";
    const tel = await env.KV.get("tel:" + x.id);
    lignes.push(
      "• " + nom + (c.username ? " — @" + c.username : " — pas de @") +
      "\n   ID " + x.id + (tel ? " · " + tel : "") + (x.t ? " · " + ilYa(Date.now() - x.t) : "")
    );
  }
  return dire(env, chat, "Contacts du bot : " + tous.length + " (20 derniers)\n\n" + (lignes.join("\n\n") || "Personne pour l'instant."), {
    inline_keyboard: [[{ text: "Annonce privée", callback_data: "ann:m" }], [{ text: "Menu", callback_data: "menu" }]],
  });
};

const messageClientAvant = messageClient;
messageClient = async function (env, m) {
  const id = m.chat.id;
  const texte = (m.text || "").trim();
  if (texte === "/numero") {
    return dire(env, id, "Si tu veux, partage ton numéro avec la boutique pour le suivi de tes commandes. /stop l'efface.", {
      keyboard: [[{ text: "Partager mon numéro", request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    });
  }
  if (m.contact && m.contact.user_id === m.from.id) {
    await env.KV.put("tel:" + id, String(m.contact.phone_number));
    return dire(env, id, "Merci, c'est enregistré.", { remove_keyboard: true });
  }
  if (texte === "/stop") await env.KV.delete("tel:" + id);
  return messageClientAvant(env, m);
};
