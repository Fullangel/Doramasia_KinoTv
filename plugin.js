// Kino plugin: Doramasia (doramasia.com) — doramas, peliculas y variedades.

const BASE = "https://doramasia.com";
const BRAND_HOST = "doramasia.com";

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

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// ---------- datos de Next.js ----------
// La pagina lleva sus datos en trozos self.__next_f.push([1,"..."]): se unen en un solo texto.
function flightOf(html) {
  let text = "";
  for (const m of html.matchAll(/self\.__next_f\.push\((\[1,"[\s\S]*?"\])\)<\/script>/g)) {
    try { text += JSON.parse(m[1])[1]; } catch { /* trozo roto: se ignora */ }
  }
  return text;
}

// Todos los arrays JSON que siguen a "clave": en ese texto, en orden.
function arraysOf(flight, key) {
  const found = [];
  const marker = `"${key}":[`;
  for (let at = flight.indexOf(marker); at !== -1; at = flight.indexOf(marker, at + marker.length)) {
    const start = at + marker.length - 1;
    let depth = 0;
    let inStr = false;
    for (let i = start; i < flight.length; i++) {
      const ch = flight[i];
      if (inStr) {
        if (ch === "\\") i++;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === "[") depth++;
      else if (ch === "]" && --depth === 0) {
        try { found.push(JSON.parse(flight.slice(start, i + 1))); } catch { /* no era JSON puro */ }
        break;
      }
    }
  }
  return found;
}

// ---------- catalogo ----------
// La API GraphQL que usa la propia web para paginar, buscar y listar capitulos.
const API = "https://user-api.seriesapi.co/graphql";
const TITLE_FIELDS = "__typename _id slug name name_es poster_path backdrop_path overview genres { name } labels { slug }";
const DORAMA_FIELDS = TITLE_FIELDS + " isTVShow first_air_date number_of_episodes number_of_episodes_online seasons { season_number status emision }";
const MOVIE_FIELDS = TITLE_FIELDS + " release_date commingSoon runtime";

async function api(query, variables) {
  const r = await kino.fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const answer = JSON.parse(await r.text());
  if (!answer.data) throw kino.error("unavailable", `catalogo respondio ${r.status}: ${answer.errors?.[0]?.message}`);
  return answer.data;
}

// ---------- enlaces de peliculas ----------
// La web los pide con una "server action" de Next.js: un POST con el id de la accion. El id puede
// cambiar cuando publican una version nueva; entonces se busca en los scripts de la pelicula.
const MOVIE_ACTION = "4001add532f83d7cda1cff9c6e163b7f1fe6fc48e1";
const MOVIE_ACTION_KEY = "movie-action";

function postMovieAction(action, movieId) {
  return kino.fetch(BASE + "/", {
    method: "POST",
    headers: { "Next-Action": action, "Content-Type": "text/plain;charset=UTF-8", Accept: "text/x-component" },
    body: JSON.stringify([{ brandHost: BRAND_HOST, movie_id: movieId }]),
  });
}

async function findMovieAction(ref) {
  const html = await getHtml(`${BASE}/${ref}`);
  // Los scripts propios de la pagina van al final: se empieza por ahi.
  const queue = [...new Set([...html.matchAll(/\/_next\/static\/chunks\/[\w~.-]+\.js/g)].map((m) => m[0]))].reverse();
  let action = null;
  await Promise.all([1, 2, 3, 4, 5, 6].map(async () => {
    while (queue.length && !action) {
      try {
        const js = await getHtml(BASE + queue.shift());
        action = /createServerReference\)\("([0-9a-f]+)",[^"]{0,120}"getMovieLinks"/.exec(js)?.[1] || action;
      } catch { /* script caido: se prueban los demas */ }
    }
  }));
  if (!action) throw kino.error("unavailable", "la web ya no publica getMovieLinks");
  log("nuevo id de getMovieLinks:", action);
  kino.storage.set(MOVIE_ACTION_KEY, action);
  return action;
}

async function movieLinks(ref, movieId) {
  let r = await postMovieAction(kino.storage.get(MOVIE_ACTION_KEY) || MOVIE_ACTION, movieId);
  if (r.status === 404 || r.status === 409) r = await postMovieAction(await findMovieAction(ref), movieId);
  if (!r.ok) throw kino.error("unavailable", "getMovieLinks respondio " + r.status);
  // La respuesta trae una linea por trozo; la 1 es el resultado.
  const line = /^1:(\[.*)$/m.exec(await r.text());
  return line ? JSON.parse(line[1]) : [];
}

// ---------- items ----------
const TMDB_IMAGE = "https://image.tmdb.org/t/p/";
const image = (path, size) => (typeof path === "string" && path.startsWith("/") ? TMDB_IMAGE + size + path : undefined);
// Un texto que empieza por "$" es una referencia interna de Next.js, no contenido.
const text = (value) => (typeof value === "string" && value && !value.startsWith("$") ? value : undefined);

const LIVE_STATUS = ["EN_EMISION", "SUBIENDO"];

// Estado y capitulos disponibles, como los chips del sitio.
function badgesOf(d) {
  const adult = (d.labels || []).some((l) => l.slug === "18") ? ["+18"] : [];
  const online = d.number_of_episodes_online;
  if (d.commingSoon === true || online === 0) return ["Próximamente", ...adult];
  const total = d.number_of_episodes;
  const season = (d.seasons || []).at(-1) || d;
  const badges = [];
  if (LIVE_STATUS.includes(season.status) || season.emision) badges.push("En emisión");
  else if (total && online >= total) badges.push("Completo");
  if (online) badges.push(total > online ? `${online} de ${total} ep.` : `${online} ep.`);
  return [...badges, ...adult];
}

function itemOf(d) {
  const slug = text(d.slug);
  const title = text(d.name_es) || text(d.name);
  if (!slug || !title) return null;
  const movie = /^Movie/.test(d.__typename || "") || d.type === "movie";
  const date = text(d.first_air_date) || text(d.release_date) || "";
  return {
    id: slug,
    ref: movie ? "peliculas/" + slug : d.isTVShow === true ? "variedades/" + slug : slug,
    title,
    originalTitle: text(d.name),
    kind: movie ? "movie" : "series",
    poster: image(d.poster_path, "w342"),
    backdrop: image(d.backdrop_path || d.serie_backdrop_path, "w780"),
    overview: text(d.overview),
    year: /^\d{4}/.test(date) ? date.slice(0, 4) : undefined,
    genres: (d.genres || []).map((g) => text(g.name)).filter(Boolean).slice(0, 5),
    badges: badgesOf(d),
    runtimeMinutes: movie && d.runtime > 0 ? d.runtime : undefined,
  };
}

// Una temporada abre su dorama: su slug es el del dorama mas "-<numero>".
function seasonItem(s) {
  // La primera temporada no necesita el "1" que le pone el sitio.
  const title = s.season_number > 1 ? s.name_es : s.serie_name_es;
  return itemOf({ ...s, name: s.serie_name || s.name, name_es: title, slug: String(s.slug || "").replace(/-\d+$/, "") });
}

function uniqueItems(list, toItem = itemOf) {
  const items = new Map();
  for (const d of list || []) {
    const item = d && toItem(d);
    if (item && !items.has(item.id)) items.set(item.id, item);
  }
  return [...items.values()];
}

// ---------- listas ----------
const SECTIONS = [["doramas", "Doramas"], ["peliculas", "Películas"], ["variedades", "Variedades"]];
const GENRES = [
  ["romance", "Romance"], ["comedia", "Comedia"], ["drama", "Drama"], ["fantasia", "Fantasía"],
  ["accion", "Acción"], ["misterio", "Misterio"], ["crimen", "Crimen"], ["thriller", "Thriller"],
  ["ciencia-ficcion", "Ciencia ficción"], ["familia", "Familia"], ["aventura", "Aventura"],
  ["terror", "Terror"], ["history", "Historia"], ["animacion", "Animación"],
];
const PAGE_SIZE = 30;

// Refs de lista: "doramas", "peliculas", "variedades", "emision", o con genero: "doramas:romance".
async function listPage(ref, page = 1) {
  const [section, genre] = ref.split(":");
  const movies = section === "peliculas";
  const filter = { commingSoon: false, ...(genre ? { genreSlugs: [genre] } : {}) };
  if (section === "emision") filter.emision = true;
  else if (!movies) filter.isTVShow = section === "variedades";
  const { list } = await api(movies
    ? `query($page: Int, $limit: Int, $filter: FilterMoviesInput) { list: paginationMovie(page: $page, limit: $limit, sort: _ID_DESC, filter: $filter) { pageInfo { hasNextPage } items { ${MOVIE_FIELDS} } } }`
    : `query($page: Int, $limit: Int, $filter: FilterDoramasInput) { list: paginationDorama(page: $page, limit: $limit, sort: _ID_DESC, filter: $filter) { pageInfo { hasNextPage } items { ${DORAMA_FIELDS} } } }`,
  { page, limit: PAGE_SIZE, filter });
  // Una serie anunciada pero sin capitulos no se puede ver todavia.
  const items = uniqueItems(list.items.filter((d) => d.number_of_episodes_online !== 0));
  return { items, more: list.pageInfo.hasNextPage };
}

// Fila de una lista; una que falla queda vacia y no tumba a las demas.
async function listRow(ref, title, genre) {
  try {
    return { id: ref.replace(":", "-"), title, ref, genre, items: (await listPage(ref)).items };
  } catch (e) {
    log("fila", ref, "fallo:", e.code || "", e.message);
    return { id: ref.replace(":", "-"), title, items: [] };
  }
}

const withItems = (rows) => rows.filter((row) => row.items.length);

// ---------- search ----------
export async function search(query) {
  const q = String(query.q || query.originalTitle || "").trim();
  if (!q) return [];
  const { doramas, movies } = await api(`query($q: String!) {
    doramas: searchFullDoramas(input: $q, page: 1, perPage: 30) { items { ${DORAMA_FIELDS} } }
    movies: searchFullMovies(input: $q, page: 1, perPage: 30) { items { ${MOVIE_FIELDS} } }
  }`, { q });
  return [...uniqueItems(doramas.items), ...uniqueItems(movies.items)];
}

// ---------- home ----------
// La portada del sitio: el destacado y sus mismas filas, en su orden.
async function frontPage() {
  const [html, movies] = await Promise.all([
    getHtml(BASE),
    listRow("peliculas", "Últimas películas", "peliculas"),
  ]);
  const flight = flightOf(html);
  const [doramas = [], , shows = []] = arraysOf(flight, "initialDoramas");
  const [fresh = [], airing = []] = arraysOf(flight, "initialSeasons");
  const [upcoming = []] = arraysOf(flight, "initialUpcoming");
  const [trending = []] = arraysOf(flight, "doramas");
  const [trendingMovies = []] = arraysOf(flight, "movies");
  const featured = (arraysOf(flight, "list").find((l) => l[0]?.backdrop_path) || []).filter((d) => d.commingSoon !== true);
  const latest = uniqueItems(doramas);

  // El episodio solo trae una foto apaisada: se usa el poster de su serie si sale en otra fila.
  const posters = new Map([...latest, ...uniqueItems(shows), ...uniqueItems(trending),
    ...uniqueItems([...fresh, ...airing], seasonItem)].map((i) => [i.id, i]));
  const episodeItem = (e) => {
    const slug = String(e.slug || "").replace(/-\d+x\d+$/, "");
    const serie = posters.get(slug);
    const title = (text(e.name_es) || text(e.name) || "").replace(/ \d+x\d+$/, "");
    if (!slug || !title) return null;
    return {
      id: slug, ref: serie?.ref || slug, title: serie?.title || title, kind: "series",
      poster: serie?.poster || image(e.still_path || e.serie_backdrop_path, "w500"),
      backdrop: image(e.serie_backdrop_path || e.still_path, "w780"),
      badges: [`T${e.season_number} · Ep. ${e.episode_number}`],
    };
  };

  const rows = withItems([
    { id: "episodios", title: "Últimos episodios", genre: "doramas", items: uniqueItems(arraysOf(flight, "initialEpisodes")[0], episodeItem) },
    { id: "doramas", title: "Últimos doramas", ref: "doramas", genre: "doramas", items: latest },
    { id: "emision", title: "Doramas en emisión", ref: "emision", genre: "doramas", items: uniqueItems(airing, seasonItem) },
    movies,
    { id: "tendencias", title: "Doramas en tendencia", genre: "doramas", items: uniqueItems(trending) },
    { id: "tendencias-peliculas", title: "Películas en tendencia", genre: "peliculas", items: uniqueItems(trendingMovies) },
    { id: "variedades", title: "Últimos TV Shows", ref: "variedades", genre: "entretenimiento", items: uniqueItems(shows) },
    { id: "temporadas", title: "Nuevas temporadas", genre: "doramas", items: uniqueItems(fresh, seasonItem) },
  ]);
  return { rows, featured, upcoming };
}

export async function home() {
  return (await frontPage()).rows;
}

// ---------- seccion propia ----------
const TABS = [{ id: "inicio", label: "Inicio" }, ...SECTIONS.map(([id, label]) => ({ id, label }))];
const TAB_GENRES = {
  doramas: ["romance", "comedia", "fantasia", "accion", "misterio", "thriller"],
  peliculas: ["romance", "comedia", "drama", "accion", "terror"],
  variedades: [],
};

function heroOf(item) {
  if (!item) return undefined;
  return { title: item.title, image: item.backdrop || item.poster, text: item.overview?.slice(0, 300) };
}

export async function section({ tab }) {
  const chosen = TABS.some((t) => t.id === tab) ? tab : "inicio";
  if (chosen === "inicio") {
    const { rows, featured, upcoming } = await frontPage();
    const stars = uniqueItems(featured);
    // En "Próximos estrenos" hay peliculas y temporadas mezcladas.
    const soon = uniqueItems(upcoming, (d) => (d.__typename === "Season" ? seasonItem(d) : itemOf(d)));
    return {
      tabs: TABS, tab: chosen, hero: heroOf(stars[0]),
      rows: withItems([{ id: "destacados", title: "Destacados", items: stars }, ...rows,
        { id: "proximos", title: "Próximos estrenos", items: soon }]),
    };
  }
  const label = SECTIONS.find(([id]) => id === chosen)[1];
  const kind = { doramas: "doramas", peliculas: "peliculas", variedades: "entretenimiento" }[chosen];
  const rows = withItems(await Promise.all([
    listRow(chosen, chosen === "variedades" ? "Todas las variedades" : "Más recientes", kind),
    ...(chosen === "doramas" ? [listRow("emision", "En emisión", kind)] : []),
    ...TAB_GENRES[chosen].map((slug) => listRow(`${chosen}:${slug}`, GENRES.find(([g]) => g === slug)[1], kind)),
  ]));
  if (!rows.length) throw kino.error("unavailable", "sin filas en " + label);
  return { tabs: TABS, tab: chosen, hero: heroOf(rows[0].items.find((i) => i.backdrop)), rows };
}

// ---------- categorias ----------
export async function categories() {
  return [
    ...SECTIONS.map(([id, title]) => ({ id, title, ref: id })),
    { id: "emision", title: "En emisión", ref: "emision" },
    ...GENRES.map(([slug, title]) => ({ id: "genero-" + slug, title, ref: "doramas:" + slug })),
  ];
}

// ---------- browse ----------
export async function browse(ref, cursor) {
  const [section, genre] = ref.split(":");
  if (!(section === "emision" || SECTIONS.some(([id]) => id === section)) || (genre && !GENRES.some(([g]) => g === genre))) {
    throw kino.error("not_found", "seccion desconocida");
  }
  const page = Number(cursor) || 1;
  const { items, more } = await listPage(ref, page);
  return { items, next: more ? String(page + 1) : undefined };
}

// ---------- fichas ----------
// Ficha de un titulo a partir de su item, con las imagenes mas grandes.
function infoOf(d) {
  const { title, overview, genres, year, runtimeMinutes } = itemOf(d);
  return { title, overview, genres, year, runtimeMinutes, poster: image(d.poster_path, "w500"), backdrop: image(d.backdrop_path, "w1280") };
}

async function movieDetail(ref) {
  const slug = ref.slice("peliculas/".length);
  const { movie } = await api(`query($slug: String!) { movie: detailMovie(filter: { slug: $slug }) { ${MOVIE_FIELDS} } }`, { slug });
  if (!movie) throw kino.error("not_found", "no existe la pelicula " + slug);
  return movie;
}

// Kino la llama al abrir una pelicula (una serie ya trae su ficha en episodes).
export async function details(ref) {
  return ref.startsWith("peliculas/") ? infoOf(await movieDetail(ref)) : null;
}

// ---------- episodes ----------
function episodeOf(e) {
  // La fecha llega en milisegundos (como texto) o en ISO.
  const date = e.air_date ? new Date(Number(e.air_date) || e.air_date) : null;
  return {
    season: e.season_number, number: e.episode_number, ref: e.slug, title: `Capítulo ${e.episode_number}`,
    still: image(e.still_path, "w300"), overview: text(e.overview),
    airDate: date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : undefined,
  };
}

async function seasonEpisodes(serieId, season) {
  const list = [];
  for (let page = 1; page <= 20; page++) {
    const { eps } = await api(`query($id: ID!, $season: Int!, $page: Int!) {
      eps: paginationEpisode(page: $page, limit: 100, sort: NUMBER_ASC, filter: { serie_id: $id, season_number: $season }) {
        pageInfo { hasNextPage } items { slug season_number episode_number still_path air_date overview count_links }
      }
    }`, { id: serieId, season, page });
    list.push(...eps.items);
    if (!eps.pageInfo.hasNextPage) break;
  }
  // El sitio lista tambien los capitulos anunciados que aun no tienen video.
  return list.filter((e) => e.count_links).map(episodeOf);
}

export async function episodes(ref) {
  // Las variedades llevan su seccion en el ref ("variedades/slug"); un dorama es solo el slug.
  const slug = ref.slice(ref.indexOf("/") + 1);
  const { serie } = await api(`query($slug: String!) { serie: detailDorama(filter: { slug: $slug }) { ${DORAMA_FIELDS} } }`, { slug });
  if (!serie) throw kino.error("not_found", "no existe la serie " + slug);
  const seasons = [...new Set((serie.seasons || []).map((x) => x.season_number))];
  const lists = await Promise.all((seasons.length ? seasons : [1]).map((n) => seasonEpisodes(serie._id, n)));
  const { runtimeMinutes, ...info } = infoOf(serie);
  return {
    series: { ...info, id: slug },
    episodes: lists.flat().sort((a, b) => a.season - b.season || a.number - b.number),
  };
}

// ---------- resolve ----------
// Servidores que sabemos reproducir, el mejor primero. primeload.co trae el video en su HTML; los
// demas lo arman con sus scripts y hay que abrirlos en el navegador oculto. Fuera de la lista:
// bysefujedu.com (captcha) y do7go.com (verificacion de Cloudflare), que Kino no puede pasar.
const SERVERS = ["primeload.co", "voe.sx", "callistanise.com", "streamtape.com", "m1xdrop.bz", "ghbrisk.com"];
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

const DELETED = /no longer available|has been deleted|can't find the (?:file|video)/i;

// Un archivo borrado se nota en un segundo; en el navegador oculto agotaria los 18 s.
async function assertAlive(url) {
  let r;
  try {
    r = await kino.fetch(url, { timeoutMs: 5000 });
  } catch { return; /* que decida el navegador */ }
  if (r.status === 404 || r.status === 410 || DELETED.test(await r.text())) throw kino.error("not_found", "archivo borrado");
}

// Stream de un servidor; lanza si no da video.
async function resolveServer(url) {
  if (new URL(url).host === FETCH_HOST) {
    const r = await kino.fetch(url, { timeoutMs: 5000 });
    const video = r.ok ? findVideo(await r.text(), r.url || url) : null;
    if (!video) throw kino.error("unavailable", "sin video, estado " + r.status);
    return { url: video, mime: mimeOf(video) };
  }
  await assertAlive(url);
  const page = await kino.browser.capture(url, { match: VIDEO_REQUEST, timeoutMs: 18000 });
  // Sin los headers de la pagina (Referer, cookies) varios servidores responden 403.
  const copies = new Map(page.media.map((m) => [m.url, { url: m.url, mime: mimeOf(m.url), headers: m.headers }]));
  if (!copies.size) throw kino.error("unavailable", "la pagina no pidio video");
  // ghbrisk pide el mismo video como master.txt y .m3u8, y el primero a veces ya no existe.
  const [first, ...rest] = [...copies.values()].sort((a, b) => /\/master\.txt/.test(a.url) - /\/master\.txt/.test(b.url));
  return { ...first, alternatives: rest };
}

// Suma a `found` los servidores de una lista de enlaces del sitio.
function addLinks(found, links) {
  for (const l of links || []) {
    try {
      const url = decodeVideoLink(l.link);
      const spanish = SPANISH.includes(l.lang) || (found.get(url)?.spanish ?? false);
      found.set(url, { url, host: new URL(url).host, spanish });
    } catch { /* enlace ilegible: se ignora */ }
  }
}

// Cada carga de la pagina muestra primeload.co y solo dos servidores mas, al azar: se pide tres
// veces a la vez y se juntan, y se repite si ninguno de los que salieron se puede capturar.
async function episodeServers(ref) {
  const found = new Map();
  for (let round = 0; round < 3; round++) {
    const pages = await Promise.allSettled([1, 2, 3].map(() => getHtml(`${BASE}/capitulos/${ref}`)));
    if (!found.size && pages.every((p) => p.status === "rejected")) throw pages[0].reason;
    for (const page of pages) {
      if (page.status === "fulfilled") addLinks(found, arraysOf(flightOf(page.value), "initialLinks")[0]);
    }
    if (!found.size || [...found.values()].some((s) => s.host !== FETCH_HOST && SERVERS.includes(s.host))) break;
  }
  return found;
}

// En peliculas el sitio guarda su respuesta varios minutos: repetir la peticion no da mas servidores.
async function movieServers(ref) {
  const movie = await movieDetail(ref);
  const found = new Map();
  addLinks(found, await movieLinks(ref, movie._id));
  if (!found.size) {
    throw kino.error("not_found", "pelicula sin enlaces: " + ref, { userMessage: "Esta película todavía no está disponible en Doramasia." });
  }
  return found;
}

export async function resolve(ref) {
  // Copia alternativa que Kino pide despues: "<titulo>|<url del servidor>".
  const bar = ref.indexOf("|");
  if (bar !== -1) return resolveServer(ref.slice(bar + 1));

  const found = await (ref.startsWith("peliculas/") ? movieServers(ref) : episodeServers(ref));
  if (!found.size) throw kino.error("not_found", "El capitulo no tiene enlaces de video");

  const servers = [...found.values()].filter((s) => SERVERS.includes(s.host))
    .sort((a, b) => b.spanish - a.spanish || SERVERS.indexOf(a.host) - SERVERS.indexOf(b.host));
  let captures = 0;
  for (const [i, { url, host }] of servers.entries()) {
    if (captures >= MAX_CAPTURES && host !== FETCH_HOST) break;
    try {
      const stream = await resolveServer(url);
      return {
        ...stream,
        label: host,
        alternatives: [
          ...(stream.alternatives || []).map((copy) => ({ ...copy, label: host })),
          ...servers.slice(i + 1).map((s) => ({ label: s.host, ref: `${ref}|${s.url}` })),
        ].slice(0, 8),
      };
    } catch (e) {
      log(host, "fallo:", e.code, e.message);
      if (host !== FETCH_HOST && e.code !== "not_found") captures++;
      // Sin navegador oculto (o sin su permiso) solo queda el servidor que se lee con fetch.
      if (e.code === "browser_unavailable" || e.code === "not_allowed") captures = MAX_CAPTURES;
    }
  }
  const hosts = [...new Set([...found.values()].map((s) => s.host))].join(", ");
  throw kino.error("unavailable", "Ningun servidor dio video: " + hosts, {
    userMessage: "Los servidores disponibles ahora no funcionan. Prueba de nuevo en unos minutos.",
  });
}

// El enlace es https://embedshortener.co/e/<JWT>: su payload trae en base64 la URL real del servidor.
function decodeVideoLink(link) {
  const payload = link.slice(link.lastIndexOf("/") + 1).split(".")[1];
  return atob(JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).link);
}
