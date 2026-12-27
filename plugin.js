// Kino plugin: Doramasia (doramasia.com) — doramas, peliculas y variedades.
// Hosts: doramasia.com, embedshortener.co, *.embedshortener.co, image.tmdb.org, upload.wikimedia.org, i.postimg.cc, brittanytotalunder.com, voe.sx, ghbrisk.com, primeload.co

const BASE = "https://doramasia.com";

// ---------- base64 decode ----------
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

// Divide el HTML en chunks pequeños, uno por cada enlace /doramas/<slug> o /peliculas/<slug>.
// Cada chunk empieza en el <a> del enlace y termina justo antes del siguiente enlace del mismo tipo.
// Esto evita aplicar regex con [\s\S]*? sobre el HTML entero (causa backtracking y timeout).
function splitByLinks(html, prefix) {
  const marker = `href="/${prefix}/`;
  const chunks = [];
  let pos = 0;
  while (true) {
    const idx = html.indexOf(marker, pos);
    if (idx === -1) break;
    const next = html.indexOf(marker, idx + marker.length);
    const chunk = next === -1 ? html.slice(idx) : html.slice(idx, next);
    chunks.push(chunk);
    pos = next;
  }
  return chunks;
}

// Extrae slug, poster y titulo de un chunk individual (ya limitado).
function parseItemChunk(chunk, prefix) {
  const slugM = new RegExp(`href="/${prefix}/([a-z0-9-]+)"`).exec(chunk);
  if (!slugM) return null;
  const slug = slugM[1];

  let poster = undefined;
  const tmdbM = /image\.tmdb\.org%2Ft%2Fp%2Fw342%2F([^%&"]+\.jpg)/.exec(chunk);
  if (tmdbM) {
    poster = "https://image.tmdb.org/t/p/w342" + tmdbM[1];
  }

  let title = slug.replace(/-/g, " ");
  const altM = /alt="([^"]+)"/.exec(chunk);
  if (altM) title = altM[1];
  else {
    const pM = /<p[^>]*>([^<]+)<\/p>/.exec(chunk);
    if (pM) title = pM[1];
  }

  return { id: slug, ref: slug, title, kind: prefix === "peliculas" ? "movie" : "series", poster };
}

// ---------- search ----------
export async function search(query) {
  const q = String(query.q || query.originalTitle || "").trim();
  if (!q) return [];
  const html = await getHtml(`${BASE}/buscar?q=${encodeURIComponent(q)}`);
  const out = [];
  const seen = new Set();

  for (const prefix of ["doramas", "peliculas"]) {
    const chunks = splitByLinks(html, prefix);
    for (const chunk of chunks) {
      const item = parseItemChunk(chunk, prefix);
      if (!item) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

// ---------- home ----------
export async function home() {
  const html = await getHtml(BASE);
  const out = [];
  const seen = new Set();

  for (const [prefix, title] of [["doramas", "Ultimos doramas"], ["peliculas", "Ultimas peliculas"]]) {
    const chunks = splitByLinks(html, prefix);
    const items = [];
    for (const chunk of chunks) {
      const item = parseItemChunk(chunk, prefix);
      if (!item) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      if (items.length >= 20) break;
    }
    if (items.length) out.push({ id: prefix, title, ref: prefix, items });
  }

  return out;
}

// ---------- browse ----------
export async function browse(ref, cursor) {
  await null;
  const page = cursor ? Number(cursor) : 1;
  if (!Number.isInteger(page) || page < 1 || page > 100) throw kino.error("not_found", "pagina invalida");

  const html = await getHtml(BASE);
  const prefix = ref;
  const chunks = splitByLinks(html, prefix);
  const items = [];
  const seen = new Set();
  let skip = (page - 1) * 20;

  for (const chunk of chunks) {
    const item = parseItemChunk(chunk, prefix);
    if (!item) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (skip > 0) { skip--; continue; }
    if (items.length >= 20) break;
    items.push(item);
  }

  return { items, next: items.length === 20 ? String(page + 1) : undefined };
}

// ---------- episodes ----------
export async function episodes(ref) {
  const html = await getHtml(`${BASE}/doramas/${ref}`);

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
    eps.push({ season, number, ref: capSlug, title: `Capitulo ${number}` });
  }
  eps.sort((a, b) => a.season - b.season || a.number - b.number);

  return { series: { title, poster, id: ref }, episodes: eps };
}

// ---------- resolve ----------
export async function resolve(ref) {
  const html = await getHtml(`${BASE}/capitulos/${ref}`);

  // Extraer initialLinks del payload Next.js
  const jsonStart = html.indexOf('"initialLinks":[');
  if (jsonStart === -1) throw new Error("No se encontraron enlaces de video en el episodio");
  const json = extractJsonAfter(html, "initialLinks");
  if (!json) throw new Error("No se pudieron parsear los enlaces de video");

  let links;
  try {
    links = JSON.parse(json);
  } catch {
    const linkMatches = /"link":"(https:\/\/embedshortener\.co\/e\/[^"]+)"/g;
    const found = [];
    let lm;
    while ((lm = linkMatches.exec(json)) !== null) {
      found.push({ link: lm[1] });
    }
    links = found;
  }

  if (!Array.isArray(links) || links.length === 0) throw new Error("No hay enlaces de video disponibles");

  // Preferir el recomendado, luego el primero con idioma espanol
  let chosen = links.find((l) => l.is_recommended) || links[0];
  const esLink = links.find((l) => l.lang === "13109" || l.lang === "38");
  if (esLink) chosen = esLink;

  const jwt = chosen.link;
  if (!jwt) throw new Error("Enlace de video sin JWT");

  const embedUrl = decodeVideoLink(jwt);

  // Seguir la cadena y buscar video directo
  let videoUrl = undefined;
  try {
    const r = await kino.fetch(embedUrl, { redirect: "follow" });
    if (r.ok) {
      const embedHtml = await r.text();

      const sourceMatch = /var\s+source\s*=\s*'([^']+\.(?:mp4|m3u8|webm))'/i.exec(embedHtml);
      if (sourceMatch) {
        videoUrl = sourceMatch[1];
      }
      if (!videoUrl) {
        const directMatch = /https?:\/\/[^"'\s<>]+\.(?:mp4|m3u8|webm)(?:\?[^"'\s<>]*)?/i.exec(embedHtml);
        if (directMatch) videoUrl = directMatch[0];
      }
      if (!videoUrl) {
        const ogTitle = /<meta[^>]*property="og:title"[^>]*content="([^"]+)"[^>]*>/i.exec(embedHtml);
        if (ogTitle) {
          const idMatch = /([a-f0-9]{16,})/.exec(ogTitle[1]);
          if (idMatch) {
            const host = new URL(embedUrl).host;
            videoUrl = `https://${host}/jwplayer/8.49.5/${idMatch[1]}.mp4`;
          }
        }
      }
    }
  } catch {
    // ignorar, usar fallback
  }

  if (!videoUrl) videoUrl = embedUrl;

  const mime = /\.(webm)$/i.test(videoUrl) ? "video/webm" : /\.(m3u8)$/i.test(videoUrl) ? "application/vnd.apple.mpegurl" : "video/mp4";

  return { url: videoUrl, mime, subtitles: [], durationMs: undefined };
}

// Decodifica el JWT de embedshortener.co y devuelve la URL real del servidor de video.
function decodeVideoLink(jwt) {
  const parts = jwt.split(".");
  if (parts.length < 2) throw new Error("JWT invalido");
  const payload = JSON.parse(b64dec(parts[1]));
  if (!payload.link) throw new Error("JWT sin link");
  return b64dec(payload.link);
}

// Extrae un array JSON que sigue a una clave en el HTML (contando corchetes).
function extractJsonAfter(html, key) {
  const search = '"' + key + '":[';
  let idx = html.indexOf(search);
  if (idx === -1) return null;
  idx = html.indexOf("[", idx);
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = idx; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "[") { depth++; }
    else if (ch === "]") { depth--; if (depth === 0) return html.slice(idx, i + 1); }
  }
  return null;
}
