// Kino plugin: Doramasia (doramasia.com) — doramas, peliculas y variedades.
// Hosts: doramasia.com, embedshortener.co, *.embedshortener.co, image.tmdb.org, upload.wikimedia.org, i.postimg.cc, brittanytotalunder.com, voe.sx, ghbrisk.com, primeload.co

const BASE = "https://doramasia.com";

function log(...args) {
  try { kino.log(...args); } catch { /* no-op */ }
}

async function getHtml(url) {
  let r;
  try {
    r = await kino.fetch(url);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    throw new Error("doramasia no respondio: " + msg);
  }
  if (!r.ok) throw new Error("doramasia respondio " + r.status);
  let text;
  try {
    text = await r.text();
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    throw new Error("doramasia no pudo leerse: " + msg);
  }
  return text;
}

// Extrae un array JSON que sigue a una clave (contando corchetes).
// Next.js lo incrusta como texto escapado (\"clave\":[...]) dentro de self.__next_f.push.
function extractJsonAfter(html, key) {
  const start = html.indexOf('\\"' + key + '\\":[');
  if (start === -1) return null;
  const end = html.indexOf("</script>", start);
  const raw = html.slice(html.indexOf("[", start), end === -1 ? html.length : end);
  // Quita un nivel de escape: \" -> " y \\ -> \
  const text = raw.replace(/\\(["\\])/g, "$1");
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) return text.slice(0, i + 1);
  }
  return null;
}

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

const SECTIONS = [["doramas", "Doramas"], ["peliculas", "Peliculas"], ["variedades", "Variedades"]];

// Items unicos de una seccion, en el orden de la pagina.
function parseItems(html, prefix, max) {
  const items = new Map();
  for (const chunk of splitByLinks(html, prefix)) {
    const item = parseItemChunk(chunk, prefix);
    if (!item) continue;
    const prev = items.get(item.id);
    if (prev) {
      if (!prev.poster) prev.poster = item.poster;
    } else if (items.size < max) items.set(item.id, item);
  }
  return [...items.values()];
}

// ---------- search ----------
export async function search(query) {
  const q = String(query.q || query.originalTitle || "").trim();
  if (!q) return [];
  const html = await getHtml(`${BASE}/buscar?q=${encodeURIComponent(q)}`);
  return SECTIONS.flatMap(([prefix]) => parseItems(html, prefix, 30));
}

// ---------- home ----------
export async function home() {
  const html = await getHtml(BASE);
  return SECTIONS
    .map(([prefix, title]) => ({ id: prefix, title, ref: prefix, items: parseItems(html, prefix, 20) }))
    .filter((row) => row.items.length);
}

// ---------- categorias ----------
export async function categories() {
  return SECTIONS.map(([prefix, title]) => ({ id: prefix, title, ref: prefix }));
}

// ---------- browse ----------
// El sitio ignora ?page=N y carga el resto con su API interna: solo hay una pagina.
export async function browse(ref) {
  if (!SECTIONS.some(([prefix]) => prefix === ref)) throw kino.error("not_found", "seccion desconocida");
  return { items: parseItems(await getHtml(`${BASE}/${ref}`), ref, 100) };
}

// ---------- episodes ----------
export async function episodes(ref) {
  // Las variedades llevan su seccion en el ref ("variedades/slug"); un dorama es solo el slug.
  const slug = ref.slice(ref.indexOf("/") + 1);
  const html = await getHtml(`${BASE}/${ref.includes("/") ? ref : "doramas/" + ref}`);

  // Las variedades no tienen JSON-LD de serie: su nombre sale de og:title.
  const og = /<meta property="og:title" content="Ver (?:dorama|KShow) (.+?) online/i.exec(html);
  let title = og ? decodeEntities(og[1]) : slug.replace(/-/g, " ");
  // La pagina trae varios JSON-LD (Organization, WebSite...); el de la serie es TVSeries.
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const data = JSON.parse(m[1]);
      if (data["@type"] === "TVSeries" && data.name) { title = decodeEntities(data.name); break; }
    } catch { /* JSON-LD roto: se prueba el siguiente */ }
  }
  const image = /<meta property="og:image" content="([^"]+)"/.exec(html);

  const eps = new Map();
  for (const m of html.matchAll(/href="\/capitulos\/([a-z0-9-]+-(\d+)x(\d+))"/g)) {
    if (!m[1].startsWith(slug + "-")) continue; // enlaces a capitulos de otras series
    eps.set(m[1], { season: Number(m[2]), number: Number(m[3]), ref: m[1], title: `Capitulo ${Number(m[3])}` });
  }
  return {
    series: { title, poster: image ? decodeEntities(image[1]) : undefined, id: slug },
    episodes: [...eps.values()].sort((a, b) => a.season - b.season || a.number - b.number),
  };
}

// ---------- resolve ----------
// Servidores que sabemos reproducir, el mejor primero. primeload.co trae el video en su HTML; los
// demas lo arman con sus scripts y hay que abrirlos en el navegador oculto. Fuera de la lista:
// bysefujedu.com (captcha) y do7go.com (verificacion de Cloudflare), que Kino no puede pasar.
const SERVERS = ["primeload.co", "voe.sx", "callistanise.com", "ghbrisk.com", "streamtape.com", "m1xdrop.bz"];
const FETCH_HOST = "primeload.co";
const SPANISH = ["13109", "38"];
// La extension va en la ruta: los pixeles de estadisticas llevan la URL del video en su query.
const VIDEO_REQUEST = "^[^?#]+(\\.m3u8|\\.mpd|\\.mp4|/master\\.txt)|/get_video\\?";
// resolve tiene 75 s en total: caben tres capturas de 18 s.
const MAX_CAPTURES = 3;

function findVideo(html, embedUrl) {
  const source = /var\s+source\s*=\s*'([^']+\.(?:mp4|m3u8|webm)[^']*)'/i.exec(html);
  if (source) return new URL(source[1], embedUrl).href;
  const direct = /https?:\/\/[^"'\s<>]+\.(?:mp4|m3u8|webm)(?:\?[^"'\s<>]*)?/i.exec(html);
  return direct ? decodeEntities(direct[0]) : null;
}

function mimeOf(url) {
  const path = url.split(/[?#]/)[0];
  if (/\.m3u8$|\/master\.txt$/i.test(path)) return "application/vnd.apple.mpegurl";
  if (/\.mpd$/i.test(path)) return "application/dash+xml";
  return /\.webm$/i.test(path) ? "video/webm" : "video/mp4";
}

// Stream de un servidor; lanza si no da video.
async function resolveServer(url) {
  if (new URL(url).host === FETCH_HOST) {
    const r = await kino.fetch(url, { timeoutMs: 5000 });
    const video = r.ok ? findVideo(await r.text(), r.url || url) : null;
    if (!video) throw kino.error("unavailable", "sin video, estado " + r.status);
    return { url: video, mime: mimeOf(video) };
  }
  const page = await kino.browser.capture(url, { match: VIDEO_REQUEST, timeoutMs: 18000 });
  const [media] = page.media;
  if (!media) throw kino.error("unavailable", "la pagina no pidio video");
  // Sin los headers de la pagina (Referer, cookies) varios servidores responden 403.
  return { url: media.url, mime: mimeOf(media.url), headers: media.headers };
}

// Cada carga de la pagina muestra primeload.co y solo dos servidores mas, al azar: se pide tres
// veces a la vez y se juntan, y se repite si ninguno de los que salieron se puede capturar.
async function listServers(ref) {
  const found = new Map();
  for (let round = 0; round < 3; round++) {
    const pages = await Promise.allSettled([1, 2, 3].map(() => getHtml(`${BASE}/capitulos/${ref}`)));
    if (!found.size && pages.every((p) => p.status === "rejected")) throw pages[0].reason;
    for (const page of pages) {
      const json = page.status === "fulfilled" ? extractJsonAfter(page.value, "initialLinks") : null;
      for (const l of json ? JSON.parse(json) : []) {
        try {
          const url = decodeVideoLink(l.link);
          const spanish = SPANISH.includes(l.lang) || (found.get(url)?.spanish ?? false);
          found.set(url, { url, host: new URL(url).host, spanish });
        } catch { /* enlace ilegible: se ignora */ }
      }
    }
    if (!found.size || [...found.values()].some((s) => s.host !== FETCH_HOST && SERVERS.includes(s.host))) break;
  }
  return found;
}

export async function resolve(ref) {
  if (ref.startsWith("peliculas/")) {
    throw kino.error("unavailable", "Doramasia no publica el enlace de las peliculas en su pagina");
  }
  // Copia alternativa que Kino pide despues: "<capitulo>|<url del servidor>".
  const bar = ref.indexOf("|");
  if (bar !== -1) return resolveServer(ref.slice(bar + 1));

  const found = await listServers(ref);
  if (!found.size) throw kino.error("not_found", "El capitulo no tiene enlaces de video");

  const servers = [...found.values()].filter((s) => SERVERS.includes(s.host))
    .sort((a, b) => b.spanish - a.spanish || SERVERS.indexOf(a.host) - SERVERS.indexOf(b.host));
  let captures = 0;
  for (const [i, { url, host }] of servers.entries()) {
    if (host !== FETCH_HOST && ++captures > MAX_CAPTURES) break;
    try {
      const stream = await resolveServer(url);
      return {
        ...stream,
        label: host,
        alternatives: servers.slice(i + 1, i + 9).map((s) => ({ label: s.host, ref: `${ref}|${s.url}` })),
      };
    } catch (e) {
      log(host, "fallo:", e.code, e.message);
      // Sin navegador oculto (o sin su permiso) solo queda el servidor que se lee con fetch.
      if (e.code === "browser_unavailable" || e.code === "not_allowed") captures = MAX_CAPTURES;
    }
  }
  const hosts = [...new Set([...found.values()].map((s) => s.host))].join(", ");
  throw kino.error("unavailable", "Ningun servidor dio video: " + hosts);
}

// Un trozo por enlace a /<prefix>/<slug>, desde su "<a" (el aria-label con el titulo va
// antes del href) hasta el "<a" del enlace siguiente.
function* splitByLinks(html, prefix) {
  const marker = `href="/${prefix}/`;
  let idx = html.indexOf(marker);
  while (idx !== -1) {
    // Sin mas enlaces hay que parar: indexOf(marker, -1) vuelve a empezar desde 0.
    const next = html.indexOf(marker, idx + marker.length);
    const end = next === -1 ? idx + 6000 : html.lastIndexOf("<a ", next);
    yield html.slice(html.lastIndexOf("<a ", idx), end);
    idx = next;
  }
}

// Extrae slug, poster y titulo de un trozo.
function parseItemChunk(chunk, prefix) {
  const m = /href="\/[a-z]+\/([a-z0-9-]+)"/.exec(chunk);
  if (!m) return null;
  const slug = m[1];
  // La imagen puede venir directa o codificada dentro de /_next/image?url=...
  const img = /image\.tmdb\.org(?:\/|%2F)t(?:\/|%2F)p(?:\/|%2F)w\d+(?:\/|%2F)([A-Za-z0-9_-]+\.\w+)/.exec(chunk);
  const label = /aria-label="Ver ([^"]+)"/.exec(chunk) || /alt="([^"]+)"/.exec(chunk);
  return {
    id: slug,
    ref: prefix === "doramas" ? slug : prefix + "/" + slug,
    title: label ? decodeEntities(label[1]) : slug.replace(/-/g, " "),
    kind: prefix === "peliculas" ? "movie" : "series",
    poster: img ? "https://image.tmdb.org/t/p/w342/" + img[1] : undefined,
  };
}

// El enlace es https://embedshortener.co/e/<JWT>: su payload trae en base64 la URL real del servidor.
function decodeVideoLink(link) {
  const payload = link.slice(link.lastIndexOf("/") + 1).split(".")[1];
  return atob(JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).link);
}
