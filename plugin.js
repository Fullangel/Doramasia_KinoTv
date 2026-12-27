// Kino plugin: Doramasia (doramasia.com) — doramas, peliculas y variedades.
// Hosts: doramasia.com, embedshortener.co, *.embedshortener.co, image.tmdb.org, upload.wikimedia.org, i.postimg.cc

const BASE = "https://doramasia.com";

// ---------- base64 decode (sin depender de atob, por si el entorno no lo tiene) ----------
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function b64dec(input) {
  input = String(input).replace(/[^A-Za-z0-9+\/=]/g, "");
  let out = "";
  for (let i = 0; i < input.length; ) {
    const c1 = B64.indexOf(input.charAt(i++));
    const c2 = B64.indexOf(input.charAt(i++));
    const c3 = B64.indexOf(input.charAt(i++));
    const c4 = B64.indexOf(input.charAt(i++));
    const b = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
    out += String.fromCharCode((b >> 16) & 255);
    if (c3 !== 64) out += String.fromCharCode((b >> 8) & 255);
    if (c4 !== 64) out += String.fromCharCode(b & 255);
  }
  return out;
}

function log(...args) {
  try { kino.log(...args); } catch { /* no-op */ }
}

async function getHtml(url) {
  const r = await kino.fetch(url);
  if (!r.ok) throw new Error("doramasia respondio " + r.status);
  return r.text();
}

// Extrae un valor JSON anidado que sigue a una clave dada en el HTML (Next.js RSC payload).
// Busca "clave":[ ... ] y devuelve el substring del array/objeto completo contando corchetes.
function extractJsonAfter(html, key) {
  const search = '"' + key + '":[';
  let idx = html.indexOf(search);
  if (idx === -1) return null;
  idx = html.indexOf("[", idx);
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = idx; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "[") { depth++; if (depth === 1 && end === -1) end = i; }
    else if (ch === "]") { depth--; if (depth === 0) return html.slice(idx, i + 1); }
  }
  return null;
}

// Decodifica el JWT de embedshortener.co y devuelve la URL real del servidor de video.
function decodeVideoLink(jwt) {
  const parts = jwt.split(".");
  if (parts.length < 2) throw new Error("JWT invalido");
  const payload = JSON.parse(b64dec(parts[1]));
  if (!payload.link) throw new Error("JWT sin link");
  return b64dec(payload.link);
}

// ---------- search ----------
export async function search(query) {
  const q = String(query.q || query.originalTitle || "").trim();
  if (!q) return [];
  const html = await getHtml(`${BASE}/buscar?q=${encodeURIComponent(q)}`);
  const out = [];
  // Enlaces de doramas y peliculas en los resultados de busqueda
  const re = /href="\/((?:doramas|peliculas)\/([a-z0-9-]+))"/g;
  let m;
  const seen = new Set();
  while ((m = re.exec(html)) !== null) {
    const slug = m[2];
    if (seen.has(slug)) continue;
    seen.add(slug);
    // Intentar extraer el titulo cercano
    const start = m.index;
    const ctx = html.slice(Math.max(0, start - 500), start);
    const titleM = /"name":"([^"]+)"/.exec(ctx);
    const title = titleM ? titleM[1] : slug.replace(/-/g, " ");
    out.push({
      id: slug,
      ref: slug,
      title,
      kind: m[1].startsWith("peliculas") ? "movie" : "series",
      poster: undefined,
      overview: undefined,
    });
  }
  return out;
}

// ---------- home ----------
export async function home() {
  const html = await getHtml(BASE);
  const out = [];

  // Ultimos doramas y peliculas de la portada: enlaces /doramas/<slug> y /peliculas/<slug>
  const addRow = (prefix, title, limit) => {
    const re = new RegExp(`href="/${prefix}/([a-z0-9-]+)"`, "g");
    const items = [];
    const seen = new Set();
    let m;
    while ((m = re.exec(html)) !== null && items.length < limit) {
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      items.push({
        id: m[1],
        ref: m[1],
        title: m[1].replace(/-/g, " "),
        kind: prefix === "peliculas" ? "movie" : "series",
      });
    }
    if (items.length) out.push({ id: prefix, title, ref: prefix, items });
  };

  addRow("doramas", "Ultimos doramas", 20);
  addRow("peliculas", "Ultimas peliculas", 20);

  // Buscar por letras (A-Z) para navegar
  // (opcional: filas por letra)

  return out;
}

// ---------- browse ----------
export async function browse(ref, cursor) {
  await null;
  const page = cursor ? Number(cursor) : 1;
  if (!Number.isInteger(page) || page < 1 || page > 100) throw kino.error("not_found", "pagina invalida");

  // La portada muestra doramas y peliculas; "Ver mas" de una fila re-fetch la portada con paginacion si existe.
  // Por ahora devolvemos los mismos items de home (sin paginacion real del sitio hasta confirmar endpoint).
  const html = await getHtml(BASE);
  const prefix = ref;
  const isMovie = prefix === "peliculas";
  const re = new RegExp(`href="/${prefix}/([a-z0-9-]+)"`, "g");
  const items = [];
  const seen = new Set();
  let m;
  let skip = (page - 1) * 20;
  while ((m = re.exec(html)) !== null) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    if (skip > 0) { skip--; continue; }
    if (items.length >= 20) break;
    items.push({
      id: m[1],
      ref: m[1],
      title: m[1].replace(/-/g, " "),
      kind: isMovie ? "movie" : "series",
    });
  }
  return { items, next: items.length === 20 ? String(page + 1) : undefined };
}

// ---------- episodes ----------
export async function episodes(ref) {
  // ref es el slug del dorama, ej: "gift"
  const html = await getHtml(`${BASE}/doramas/${ref}`);

  // Extraer metadatos basicos del JSON-LD si existe
  let title = ref.replace(/-/g, " ");
  let poster = undefined;
  const ld = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
  if (ld) {
    try {
      const data = JSON.parse(ld[1]);
      if (data.name) title = data.name;
      if (data.image) poster = data.image;
    } catch { /* no-op */ }
  }

  // Extraer enlaces de capitulos: /capitulos/<slug>-<season>x<episode>
  const eps = [];
  const seen = new Set();
  const re = /href="\/capitulos\/([a-z0-9-]+-\dx\d+)"/g;
  let mm;
  while ((mm = re.exec(html)) !== null) {
    const capSlug = mm[1];
    if (seen.has(capSlug)) continue;
    seen.add(capSlug);
    const m2 = /-(\d+)x(\d+)$/.exec(capSlug);
    const season = m2 ? Number(m2[1]) : 1;
    const number = m2 ? Number(m2[2]) : 1;
    eps.push({
      season,
      number,
      ref: capSlug,
      title: `Capitulo ${number}`,
    });
  }
  eps.sort((a, b) => a.season - b.season || a.number - b.number);

  return {
    series: { title, poster, id: ref },
    episodes: eps,
  };
}

// ---------- resolve ----------
export async function resolve(ref) {
  // ref es el slug del capitulo, ej: "gift-1x3"
  const html = await getHtml(`${BASE}/capitulos/${ref}`);

  // Extraer initialLinks del payload Next.js
  const json = extractJsonAfter(html, "initialLinks");
  if (!json) throw new Error("No se encontraron enlaces de video en el episodio");

  let links;
  try {
    links = JSON.parse(json);
  } catch {
    // Si falla el parse directo, intentar extraer los objetos de link manualmente
    const linkMatches = /"link":"(https:\/\/embedshortener\.co\/e\/[^"]+)"/g;
    const found = [];
    let lm;
    while ((lm = linkMatches.exec(json)) !== null) {
      found.push({ link: lm[1] });
    }
    links = found;
  }

  if (!Array.isArray(links) || links.length === 0) throw new Error("No hay enlaces de video disponibles");

  // Preferir el recomendado, luego el primero con idioma espanol (lang 13109 o 38)
  let chosen = links.find((l) => l.is_recommended) || links[0];
  const esLink = links.find((l) => l.lang === "13109" || l.lang === "38");
  if (esLink) chosen = esLink;

  const jwt = chosen.link;
  if (!jwt) throw new Error("Enlace de video sin JWT");

  const videoUrl = decodeVideoLink(jwt);

  // Intentar seguir redirects para obtener el archivo de video final si es un acortador/embed
  let finalUrl = videoUrl;
  try {
    const r = await kino.fetch(videoUrl, { redirect: "follow" });
    if (r.ok && r.url) finalUrl = r.url;
  } catch {
    // Si falla el follow, usar la url directa del JWT
  }

  // Determinar mime por extension
  const mime = /\.(webm)$/i.test(finalUrl) ? "video/webm" : "video/mp4";

  return {
    url: finalUrl,
    mime,
    subtitles: [],
    durationMs: undefined,
  };
}
