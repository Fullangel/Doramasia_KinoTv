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

// Extrae un valor JSON anidado que sigue a una clave dada en el HTML (Next.js RSC payload).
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

  // Patrón: <a href="/doramas/<slug>"> ... <img ... src="/_next/image?url=...image.tmdb.org...<poster>.jpg" ... alt="<título>"> ... <p><título></p>
  // Usamos [\s\S] porque el HTML está en líneas enormes
  const re = /<a[^>]*href="\/(?:doramas|peliculas)\/([a-z0-9-]+)"[^>]*>[\s\S]*?<img[^>]*data-nimg="1"[\s\S]*?src(?:et)?="([^"]*image\.tmdb\.org[^"]*)"[\s\S]*?>[\s\S]*?<p[^>]*>([^<]+)<\/p>/g;
  let m;
  const seen = new Set();
  while ((m = re.exec(html)) !== null) {
    const slug = m[1];
    if (seen.has(slug)) continue;
    seen.add(slug);

    // Decodificar la URL de la imagen (está URL-encoded en el src de Next.js)
    let poster = undefined;
    const imgSrc = m[2];
    const tmdbMatch = /image\.tmdb\.org%2Ft%2Fp%2Fw342%2F([^%&"]+\.jpg)/.exec(imgSrc);
    if (tmdbMatch) {
      poster = "https://image.tmdb.org/t/p/w342" + tmdbMatch[1];
    }

    const title = m[3] || slug.replace(/-/g, " ");
    const kind = m[0].includes("/peliculas/") ? "movie" : "series";

    out.push({
      id: slug,
      ref: slug,
      title,
      kind,
      poster,
      overview: undefined,
    });
  }
  return out;
}

// ---------- home ----------
export async function home() {
  const html = await getHtml(BASE);
  const out = [];

  const addRow = (prefix, title, limit) => {
    const re = new RegExp(`href="/${prefix}/([a-z0-9-]+)"`, "g");
    const items = [];
    const seen = new Set();
    let m;
    // Patrón para extraer poster junto con cada resultado en la portada
    const itemRe = new RegExp(`href="/${prefix}/([a-z0-9-]+)"[\\s\\S]*?<img[^>]*data-nimg="1"[\\s\\S]*?src(?:et)?="([^"]*image\\.tmdb\\.org[^"]*)"[\\s\\S]*?>[\\s\\S]*?<p[^>]*>([^<]+)<\\/p>`, "g");
    let im;
    while ((im = itemRe.exec(html)) !== null && items.length < limit) {
      const slug = im[1];
      if (seen.has(slug)) continue;
      seen.add(slug);

      let poster = undefined;
      const tmdbMatch = /image\.tmdb\.org%2Ft%2Fp%2Fw342%2F([^%&"]+\.jpg)/.exec(im[2]);
      if (tmdbMatch) {
        poster = "https://image.tmdb.org/t/p/w342" + tmdbMatch[1];
      }

      items.push({
        id: slug,
        ref: slug,
        title: im[3] || slug.replace(/-/g, " "),
        kind: prefix === "peliculas" ? "movie" : "series",
        poster,
      });
    }
    if (items.length) out.push({ id: prefix, title, ref: prefix, items });
  };

  addRow("doramas", "Ultimos doramas", 20);
  addRow("peliculas", "Ultimas peliculas", 20);

  return out;
}

// ---------- browse ----------
export async function browse(ref, cursor) {
  await null;
  const page = cursor ? Number(cursor) : 1;
  if (!Number.isInteger(page) || page < 1 || page > 100) throw kino.error("not_found", "pagina invalida");

  const html = await getHtml(BASE);
  const prefix = ref;
  const isMovie = prefix === "peliculas";
  const itemRe = new RegExp(`href="/${prefix}/([a-z0-9-]+)"[\\s\\S]*?<img[^>]*data-nimg="1"[\\s\\S]*?src(?:et)?="([^"]*image\\.tmdb\\.org[^"]*)"[\\s\\S]*?>[\\s\\S]*?<p[^>]*>([^<]+)<\\/p>`, "g");
  const items = [];
  const seen = new Set();
  let m;
  let skip = (page - 1) * 20;
  while ((m = itemRe.exec(html)) !== null) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    if (skip > 0) { skip--; continue; }
    if (items.length >= 20) break;

    let poster = undefined;
    const tmdbMatch = /image\.tmdb\.org%2Ft%2Fp%2Fw342%2F([^%&"]+\.jpg)/.exec(m[2]);
    if (tmdbMatch) {
      poster = "https://image.tmdb.org/t/p/w342" + tmdbMatch[1];
    }

    items.push({
      id: m[1],
      ref: m[1],
      title: m[3] || m[1].replace(/-/g, " "),
      kind: isMovie ? "movie" : "series",
      poster,
    });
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
  const html = await getHtml(`${BASE}/capitulos/${ref}`);

  const json = extractJsonAfter(html, "initialLinks");
  if (!json) throw new Error("No se encontraron enlaces de video en el episodio");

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

  // Seguir la cadena: fetch a la URL de embebido y buscar video directo
  let videoUrl = undefined;
  try {
    const r = await kino.fetch(embedUrl, { redirect: "follow" });
    if (r.ok) {
      const embedHtml = await r.text();

      // Buscar patrones de video directo en el HTML del embebido
      // 1) var source='...'
      const sourceMatch = /var\s+source\s*=\s*'([^']+\.(?:mp4|m3u8|webm))'/i.exec(embedHtml);
      if (sourceMatch) {
        videoUrl = sourceMatch[1];
      }
      // 2) URL directa .mp4 o .m3u8 en el HTML
      if (!videoUrl) {
        const directMatch = /https?:\/\/[^"'\s<>]+\.(?:mp4|m3u8|webm)(?:\?[^"'\s<>]*)?/i.exec(embedHtml);
        if (directMatch) videoUrl = directMatch[0];
      }
      // 3) Para VOE: buscar en og:title el ID del video
      if (!videoUrl) {
        const ogTitle = /<meta[^>]*property="og:title"[^>]*content="([^"]+)"[^>]*>/i.exec(embedHtml);
        if (ogTitle) {
          const titleContent = ogTitle[1];
          const idMatch = /([a-f0-9]{16,})/.exec(titleContent);
          if (idMatch) {
            const host = new URL(embedUrl).host;
            videoUrl = `https://${host}/jwplayer/8.49.5/${idMatch[1]}.mp4`;
          }
        }
      }
    }
  } catch {
    // Si falla el fetch, intentar con la URL directa del JWT
  }

  if (!videoUrl) {
    // Fallback: usar la URL de embebido (Kino probablemente no pueda reproducirla, pero al menos se intenta)
    videoUrl = embedUrl;
  }

  const mime = /\.(webm)$/i.test(videoUrl) ? "video/webm" : /\.(m3u8)$/i.test(videoUrl) ? "application/vnd.apple.mpegurl" : "video/mp4";

  return {
    url: videoUrl,
    mime,
    subtitles: [],
    durationMs: undefined,
  };
}
