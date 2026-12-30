// Kino plugin: Doramasia (doramasia.com) — doramas, peliculas y variedades.

const BASE = "https://doramasia.com";
const BRAND_HOST = "doramasia.com";

function log(...args) {
  try { kino.log(...args); } catch { /* no-op */ }
}

// ---------- avisos ----------
// Todo lo que la persona puede leer cuando algo falla: [codigo de Kino, frase]. Kino solo muestra la
// frase con uno de sus cinco codigos y si no parece codigo ni lleva direcciones web.
const NOTICES = {
  down: ["unavailable", "Doramasia está fuera de servicio en este momento. No es un problema de tu dispositivo. Vuelve a intentarlo más tarde."],
  offline: ["unavailable", "No se pudo conectar con Doramasia. Revisa tu conexión a internet y vuelve a intentarlo."],
  slow: ["unavailable", "Doramasia está tardando demasiado en responder. Vuelve a intentarlo en unos minutos."],
  crowded: ["rate_limited", "Doramasia recibió demasiadas consultas seguidas. Espera un minuto y vuelve a intentarlo."],
  rejected: ["unavailable", "Doramasia no aceptó la conexión en este momento. Vuelve a intentarlo más tarde."],
  unreadable: ["unavailable", "No se pudo leer la información de Doramasia. Si sigue pasando, busca una actualización de este plugin."],
  gone: ["not_found", "Este contenido ya no está disponible en Doramasia."],
  noMovie: ["not_found", "Esta película todavía no está disponible en Doramasia."],
  noEpisode: ["not_found", "Este capítulo todavía no tiene video en Doramasia."],
  deleted: ["not_found", "El video fue borrado de los servidores. Prueba con otro título o vuelve más adelante."],
  unsupported: ["unavailable", "Este video solo está en servidores que el plugin todavía no puede reproducir."],
  rotating: ["unavailable", "Ahora mismo no hay un servidor que funcione para esta película. Doramasia los va cambiando: prueba otra vez en un par de minutos."],
  browser: ["unavailable", "Para reproducir este video hace falta el navegador oculto. Revisa los permisos del plugin en Ajustes."],
  servers: ["unavailable", "Los servidores de video no respondieron. Vuelve a intentarlo en unos minutos."],
};

// El detalle tecnico solo va al registro del plugin; la persona lee la frase.
function failure(name, detail) {
  const [code, userMessage] = NOTICES[name];
  return kino.error(code, detail, { userMessage });
}

function statusFailure(status, what) {
  const name = status === 404 || status === 410 ? "gone" : status === 429 ? "crowded" : status >= 500 ? "down" : "rejected";
  return failure(name, what + " respondio " + status);
}

// Aviso para un video que no se pudo sacar de su servidor.
const videoNotice = ({ code }) => (code === "not_found" ? "deleted" : code === "browser_unavailable" || code === "not_allowed" ? "browser" : "servers");

// Convierte cualquier error (red, codigo, datos inesperados) en uno de los avisos de arriba.
const NOTICE_OF = { network: "offline", timeout: "slow", rate_limited: "crowded", not_found: "gone" };
function toNotice(e) {
  // Kino ya explica por su cuenta que la persona no aprobo un sitio.
  if (e?.userMessage || e?.code === "host_not_allowed") return e;
  return failure(NOTICE_OF[e?.code] || "unreadable", [e?.code, e?.message || String(e)].filter(Boolean).join(": "));
}

// Envuelve lo que Kino llama: ningun error sale sin pasar por toNotice.
const guarded = (run) => async (...args) => {
  try {
    return await run(...args);
  } catch (e) {
    const notice = toNotice(e);
    log("error:", notice.code, notice.message);
    throw notice;
  }
};

async function getHtml(url) {
  const r = await kino.fetch(url);
  if (!r.ok) throw statusFailure(r.status, "doramasia");
  return r.text();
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
  // Con el servidor caido o una conexion rechazada llega una pagina HTML, no JSON.
  if (r.status === 403 || r.status === 429 || r.status >= 500) throw statusFailure(r.status, "catalogo");
  const answer = JSON.parse(await r.text());
  if (!answer.data) throw failure("unreadable", `catalogo respondio ${r.status}: ${answer.errors?.[0]?.message}`);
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
  if (!action) throw failure("unreadable", "la web ya no publica getMovieLinks");
  log("nuevo id de getMovieLinks:", action);
  kino.storage.set(MOVIE_ACTION_KEY, action);
  return action;
}

async function movieLinks(ref, movieId) {
  let r = await postMovieAction(kino.storage.get(MOVIE_ACTION_KEY) || MOVIE_ACTION, movieId);
  if (r.status === 404 || r.status === 409) r = await postMovieAction(await findMovieAction(ref), movieId);
  if (!r.ok) throw statusFailure(r.status, "getMovieLinks");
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
    return { id: ref.replace(":", "-"), title, items: [], error: e };
  }
}

const withItems = (rows) => rows.filter((row) => row.items.length);

// Las filas con titulos; si no queda ninguna, el motivo por el que fallo la primera.
function filledRows(rows, where) {
  const filled = withItems(rows);
  if (!filled.length) throw rows.find((row) => row.error)?.error || failure("unreadable", "sin filas en " + where);
  return filled;
}

// ---------- search ----------
export const search = guarded(async (query) => {
  const q = String(query.q || query.originalTitle || "").trim();
  if (!q) return [];
  const { doramas, movies } = await api(`query($q: String!) {
    doramas: searchFullDoramas(input: $q, page: 1, perPage: 30) { items { ${DORAMA_FIELDS} } }
    movies: searchFullMovies(input: $q, page: 1, perPage: 30) { items { ${MOVIE_FIELDS} } }
  }`, { q });
  return [...uniqueItems(doramas.items), ...uniqueItems(movies.items)];
});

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

  const rows = filledRows([
    { id: "episodios", title: "Últimos episodios", genre: "doramas", items: uniqueItems(arraysOf(flight, "initialEpisodes")[0], episodeItem) },
    { id: "doramas", title: "Últimos doramas", ref: "doramas", genre: "doramas", items: latest },
    { id: "emision", title: "Doramas en emisión", ref: "emision", genre: "doramas", items: uniqueItems(airing, seasonItem) },
    movies,
    { id: "tendencias", title: "Doramas en tendencia", genre: "doramas", items: uniqueItems(trending) },
    { id: "tendencias-peliculas", title: "Películas en tendencia", genre: "peliculas", items: uniqueItems(trendingMovies) },
    { id: "variedades", title: "Últimos TV Shows", ref: "variedades", genre: "entretenimiento", items: uniqueItems(shows) },
    { id: "temporadas", title: "Nuevas temporadas", genre: "doramas", items: uniqueItems(fresh, seasonItem) },
  ], "portada");
  return { rows, featured, upcoming };
}

export const home = guarded(async () => {
  return (await frontPage()).rows;
});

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

// Destacados y filas de una pestaña: los usan la seccion y la pantalla propia.
async function tabPage(tab) {
  if (tab === "inicio") {
    const { rows, featured, upcoming } = await frontPage();
    // En "Próximos estrenos" hay peliculas y temporadas mezcladas.
    const soon = uniqueItems(upcoming, (d) => (d.__typename === "Season" ? seasonItem(d) : itemOf(d)));
    return { stars: uniqueItems(featured), rows: withItems([...rows, { id: "proximos", title: "Próximos estrenos", items: soon }]) };
  }
  const kind = { doramas: "doramas", peliculas: "peliculas", variedades: "entretenimiento" }[tab];
  const rows = filledRows(await Promise.all([
    listRow(tab, tab === "variedades" ? "Todas las variedades" : "Más recientes", kind),
    ...(tab === "doramas" ? [listRow("emision", "En emisión", kind)] : []),
    ...TAB_GENRES[tab].map((slug) => listRow(`${tab}:${slug}`, GENRES.find(([g]) => g === slug)[1], kind)),
  ]), tab);
  return { stars: rows[0].items.filter((i) => i.backdrop), rows };
}

const tabOf = (tab) => (TABS.some((t) => t.id === tab) ? tab : "inicio");

export const section = guarded(async ({ tab }) => {
  const chosen = tabOf(tab);
  const { stars, rows } = await tabPage(chosen);
  const featured = chosen === "inicio" ? withItems([{ id: "destacados", title: "Destacados", items: stars }]) : [];
  return { tabs: TABS, tab: chosen, hero: heroOf(stars[0]), rows: [...featured, ...rows] };
});

// ---------- pantalla propia ----------
// La misma portada dibujada por el plugin: es la unica forma de tener el logo en la barra.
const PAGE_TTL = 10 * 60 * 1000;
const MAX_STARS = 6;
// Las filas no caben en el estado de la pantalla (64 KB): se guardan aqui y el estado solo dice cual ver.
const pages = new Map();

async function loadPage(tab) {
  const kept = pages.get(tab);
  if (kept && Date.now() - kept.at < PAGE_TTL) return kept.page;
  const page = await tabPage(tab);
  pages.set(tab, { page, at: Date.now() });
  return page;
}

// Recorta en una palabra completa.
function shorten(value, max) {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : line.slice(0, max).replace(/\s+\S*$/, "") + "…";
}

function starCard(item) {
  const { ref, kind, id, title } = item;
  return {
    type: "heroCard", title, text: item.overview && shorten(item.overview, 160),
    image: item.backdrop?.replace("/w780/", "/w1280/") || item.poster,
    buttons: [{ type: "ElevatedButton", icon: "play", labelText: "Ver ahora", onPressed: { go: { title: { ref, kind, id, title } } } }],
  };
}

const SKELETON = [
  { type: "Skeleton", shape: "block", height: 240, fill: true },
  { type: "Skeleton", shape: "line", width: 160 },
  { type: "Row", gap: 12, children: [1, 2, 3].map(() => ({ type: "Skeleton", shape: "card", flex: 1 })) },
];

// `failed` es la frase del aviso, que screenEvent guarda en el estado.
const failedNodes = (failed) => [
  { type: "errorState", title: "No se pudo cargar Doramasia", text: failed },
  { type: "ElevatedButton", icon: "refresh", labelText: "Reintentar", onPressed: "retry", alignSelf: "center", autofocus: true },
];

const railsOf = (tab, rows) => rows.map(({ id, title, ref, items }) => ({ type: "titleRail", key: `${tab}-${id}`, title, ref, items }));

function pageNodes(tab, { stars, rows }) {
  const cards = stars.slice(0, MAX_STARS).map(starCard);
  return [
    ...(cards.length ? [{ type: "PageView", key: "destacados-" + tab, autoPlayMs: 7000, children: cards }] : []),
    ...railsOf(tab, rows),
  ];
}

// Kino con modo inmersivo: sin barra, con el logo y las pestañas sobre la imagen de la portada.
const STAGE_HEIGHT = { compact: 480, expanded: 400 };

function coverPage(item) {
  const { ref, kind, id, title } = item;
  const facts = [...(item.badges || []), ...(item.genres || [])].slice(0, 4).join("  ·  ");
  return {
    type: "Stack", key: "portada-" + id, fill: true, height: STAGE_HEIGHT,
    children: [
      { type: "Image", url: item.backdrop?.replace("/w780/", "/w1280/") || item.poster, alt: title, fit: "cover", focus: "top", fill: true, height: STAGE_HEIGHT, fallback: { type: "Stack", color: "surface", children: [] } },
      { type: "Image", url: SHADE_TOP, fit: "cover", fill: true, height: 160, positioned: { top: 0, left: 0, right: 0 } },
      { type: "Image", url: SHADE_BOTTOM, fit: "cover", fill: true, height: 320, positioned: { bottom: 0, left: 0, right: 0 } },
      {
        type: "Column", gap: 8, padding: 16, positioned: { bottom: 0, left: 0, right: 0 },
        children: [
          { type: "Text", text: title, style: "h2", maxLines: 2 },
          ...(facts ? [{ type: "Text", text: facts, style: "label", maxLines: 1 }] : []),
          ...(item.overview ? [{ type: "Text", text: shorten(item.overview, 160), style: "p", maxLines: 3, maxWidth: 560 }] : []),
          { type: "ElevatedButton", icon: "play", labelText: "Ver ahora", onPressed: { go: { title: { ref, kind, id, title } } } },
        ],
      },
    ],
  };
}

// El TabBar de Kino puede pintar su propio fondo; estas pestañas son solo texto.
function tabLink({ id, label }, chosen) {
  return {
    type: "Column", key: "ir-" + id, gap: 4, padding: 8, onTap: { event: "tab", arg: id },
    children: [
      { type: "Text", text: label, style: "h5", opacity: id === chosen ? 1 : 0.75 },
      { type: "Stack", height: 16, width: 24, children: id === chosen ? [{ type: "Divider", color: "primary", positioned: { top: 0, left: 0, right: 0 } }] : [] },
    ],
  };
}

function immersiveScreen(tab, page, failed, { device, insets }) {
  const tv = device === "tv";
  const top = (insets?.top || 0) + (tv ? 16 : 4);
  const links = { type: "SingleChildScrollView", direction: "horizontal", children: [{ type: "Row", gap: 4, children: TABS.map((t) => tabLink(t, tab)) }] };
  const search = { type: "IconButton", icon: "search", labelText: "Buscar en Doramasia", onPressed: { go: { search: { q: "" } } } };
  // La esquina derecha queda libre: ahi dibuja Kino su boton de cerrar.
  const header = tv
    ? [{ type: "Row", gap: 16, crossAxisAlignment: "center", positioned: { top, left: 16, right: 72 }, children: [LOGO_IMAGE, { ...links, flex: 1 }, search] }]
    : [
      { type: "Row", crossAxisAlignment: "center", positioned: { top, left: 16, right: 56 }, children: [LOGO_IMAGE, { type: "Spacer", flex: 1 }, search] },
      { ...links, positioned: { top: top + 48, left: 8, right: 0 } },
    ];
  const stars = page?.stars.slice(0, MAX_STARS) || [];
  let stage = { type: "SizedBox", height: 160, fill: true };
  if (stars.length) stage = { type: "PageView", key: "destacados-" + tab, autoPlayMs: 7000, children: stars.map(coverPage) };
  else if (!page && !failed) stage = { type: "Skeleton", shape: "block", height: STAGE_HEIGHT, fill: true };
  const below = failed ? failedNodes(failed) : page ? railsOf(tab, page.rows) : SKELETON.slice(1);
  return {
    type: "Scaffold", immersive: true,
    body: {
      type: "SingleChildScrollView", key: "cuerpo-" + tab,
      children: [
        { type: "Stack", fill: true, children: [stage, ...header] },
        { type: "Column", fill: true, gap: 24, padding: { start: 16, end: 16, top: 16, bottom: 48 }, children: below },
      ],
    },
  };
}

function noticeText(e) {
  const notice = toNotice(e);
  log("pantalla:", notice.code, notice.message);
  return notice.userMessage || NOTICES.rejected[1];
}

export async function screen({ state, caps, device, insets }) {
  const tab = tabOf(state.tab);
  // Kino pudo cerrar el motor con la pantalla abierta: entonces se carga otra vez.
  let { failed } = state;
  let page = null;
  if (state.tab && !failed) {
    try {
      page = pages.get(tab)?.page || await loadPage(tab);
    } catch (e) {
      failed = noticeText(e);
    }
  }
  if (caps?.includes("immersive")) return immersiveScreen(tab, page, failed, { device, insets });
  return {
    type: "Scaffold",
    appBar: {
      type: "AppBar", mergeWithKinoBar: true, dense: true, divider: false,
      leading: { type: "IconButton", icon: "arrow_back", labelText: "Atrás", onPressed: { go: { close: true } } },
      title: LOGO_IMAGE,
      actions: [{ type: "IconButton", icon: "search", labelText: "Buscar en Doramasia", onPressed: { go: { search: { q: "" } } } }],
      bottom: { type: "TabBar", key: "tabs", value: tab, onChanged: "tab", divider: false, tabs: TABS.map((t) => ({ value: t.id, label: t.label })) },
    },
    body: { type: "SingleChildScrollView", key: "cuerpo-" + tab, padding: 16, gap: 24, children: failed ? failedNodes(failed) : page ? pageNodes(tab, page) : SKELETON },
  };
}

export async function screenEvent({ name, arg, value, state }) {
  if (!["open", "tab", "retry"].includes(name)) return null;
  const tab = tabOf(name === "tab" ? value || arg : state.tab);
  try {
    await loadPage(tab);
    return { state: { tab, failed: null } };
  } catch (e) {
    return { state: { tab, failed: noticeText(e) } };
  }
}

// Logo oficial de doramasia.com, reducido a 160 px de alto.
const LOGO = "data:image/png;base64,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";
const LOGO_IMAGE = {
  type: "Image", url: LOGO, alt: "Doramasia", aspect: "2.41:1", fit: "contain", height: 40,
  fallback: { type: "Text", text: "Doramasia", style: "h3" },
};
// Degradados: negro hacia abajo para leer la cabecera, y hacia el fondo de Kino (#0E0E0E) al pie de la portada.
const SHADE_TOP = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAABQAAAABACAYAAABFhNo8AAACC0lEQVR42u3DvQoIAACF0c9fRJIkSUlKSkkppZRSSillUMqgDMqgDAZlMBgMBoPBYDAYDAaLF/QcbufUqfqrqqqqqs7uj6qqqqo6u9+qqqqq6ux+qaqqqqqz+6mqqqqqzu6Hqqqqqjq776qqqqrq7L6pqqqqqrP7qqqqqqrO7ouqqqqqOrvPqqqqqursPqmqqqqqs/uoqqqqqs7ug6qqqqo6u/eqqqqq6uzeqaqqqqqze6uqqqqqzu6Nqqqqqjq716qqqqrq7F6pqqqqqrN7qaqqqqrO7oWqqqqqOrvnqqqqqursnqmqqqqqs3uqqqqqqs7uiaqqqqo6u8eqqqqq6uweqaqqqqqze6iqqqqqzu6Bqqqqqjq7+6qqqqrq7O6pqqqqqrO7q6qqqqrO7o6qqqqqOrvbqqqqqursbqmqqqqqs7upqqqqqs7uhqqqqqo6u+uqqqqq6uyuqaqqqqqzu6qqqqqqzu6Kqqqqqjq7y6qqqqrq7C6pqqqqqrO7qKqqqqrO7oKqqqqqOrvzqqqqqurszqmqqqqqszurqqqqqs7ujKqqqqo6u9Oqqqqq6uxOqaqqqqqzO6mqqqqqzu6Eqqqqqjq746qqqqrq7I6pqqqqqrM7qqqqqqrO7oiqqqqqOrvDqqqqqursDqmqqqqqszuoqqqqqs7ugKqqqqo6GwAAAAAAAAAAAPjv/AM0Jbo47/CycQAAAABJRU5ErkJggg==";
const SHADE_BOTTOM = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAABQAAAABACAYAAABFhNo8AAACbklEQVR42u3YkVaEAQCE0ZUg+SVIkiBJgiQJkiBZCZIkSJIgSYIkCVaSIEmClSRIgiQJkiRIkiBJgqDOvMacO+fceYhvNAzDCAAAAADolJsBAAAAADolAM4CAAAAAJ0SAM3MzMzMzMzMzKx0CYBzAAAAAECnBMB5AAAAAKBTAuACAAAAANApAXARAAAAAOiUALgEAAAAAHRKAFwGAAAAADolAK4AAAAAAJ0SAFcBAAAAgE4JgGsAAAAAQKcEwHUAAAAAoFMC4AYAAAAA0CkBcBMAAAAA6JQAuAUAAAAAdEoAHAMAAAAAnRIAtwEAAACATgmAOwAAAABApwTAXQAAAACgUwLgHgAAAADQKQFwHwAAAADolAB4AAAAAAB0SgA8BAAAAAA6JQAeAQAAAACdEgCPAQAAAIBOCYAnAAAAAECnBMBTAAAAAKBTAuAZAAAAANApAfAcAAAAAOiUADgBAAAAADolAF4AAAAAAJ0SAC8BAAAAgE4JgFcAAAAAQKcEwGsAAAAAoFMC4A0AAAAA0CkBcAoAAAAAdEoAvAUAAAAAOiUA3gEAAAAAnRIA7wEAAACATgmADwAAAABApwTARwAAAACgUwLgEwAAAADQKQHwGQAAAADolAD4AgAAAAB0SgB8BQAAAAA6JQC+AQAAAACdEgDfAQAAAIBOCYAfAAAAAECnBMBPAAAAAKBTAuAXAAAAANApAfAbAAAAAOiUAPgDAAAAAHRKAPwFAAAAADolAP4BAAAAAJ0EQAAAAAAQAAEAAAAAARAAAAAAEAABAAAAAAEQAAAAABAAAQAAAAABEAAAAAAEQAAAAACgyT/ZkWCZj69QswAAAABJRU5ErkJggg==";

// ---------- categorias ----------
export const categories = guarded(async () => {
  return [
    ...SECTIONS.map(([id, title]) => ({ id, title, ref: id })),
    { id: "emision", title: "En emisión", ref: "emision" },
    ...GENRES.map(([slug, title]) => ({ id: "genero-" + slug, title, ref: "doramas:" + slug })),
  ];
});

// ---------- browse ----------
export const browse = guarded(async (ref, cursor) => {
  const [section, genre] = ref.split(":");
  if (!(section === "emision" || SECTIONS.some(([id]) => id === section)) || (genre && !GENRES.some(([g]) => g === genre))) {
    throw failure("gone", "seccion desconocida: " + ref);
  }
  const page = Number(cursor) || 1;
  const { items, more } = await listPage(ref, page);
  return { items, next: more ? String(page + 1) : undefined };
});

// ---------- fichas ----------
// Ficha de un titulo a partir de su item, con las imagenes mas grandes.
function infoOf(d) {
  const { title, overview, genres, year, runtimeMinutes } = itemOf(d);
  return { title, overview, genres, year, runtimeMinutes, poster: image(d.poster_path, "w500"), backdrop: image(d.backdrop_path, "w1280") };
}

async function movieDetail(ref) {
  const slug = ref.slice("peliculas/".length);
  const { movie } = await api(`query($slug: String!) { movie: detailMovie(filter: { slug: $slug }) { ${MOVIE_FIELDS} } }`, { slug });
  if (!movie) throw failure("gone", "no existe la pelicula " + slug);
  return movie;
}

// Kino la llama al abrir una pelicula (una serie ya trae su ficha en episodes).
export const details = guarded(async (ref) => {
  return ref.startsWith("peliculas/") ? infoOf(await movieDetail(ref)) : null;
});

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

export const episodes = guarded(async (ref) => {
  // Las variedades llevan su seccion en el ref ("variedades/slug"); un dorama es solo el slug.
  const slug = ref.slice(ref.indexOf("/") + 1);
  const { serie } = await api(`query($slug: String!) { serie: detailDorama(filter: { slug: $slug }) { ${DORAMA_FIELDS} } }`, { slug });
  if (!serie) throw failure("gone", "no existe la serie " + slug);
  const seasons = [...new Set((serie.seasons || []).map((x) => x.season_number))];
  const lists = await Promise.all((seasons.length ? seasons : [1]).map((n) => seasonEpisodes(serie._id, n)));
  const { runtimeMinutes, ...info } = infoOf(serie);
  return {
    series: { ...info, id: slug },
    episodes: lists.flat().sort((a, b) => a.season - b.season || a.number - b.number),
  };
});

// ---------- resolve ----------
// Servidores que sabemos reproducir, el mejor primero. Si el video no esta en su HTML hay que
// abrirlos en el navegador oculto. Fuera de la lista:
// bysefujedu.com (captcha), do7go.com (verificacion de Cloudflare) y primeload.co, que da por WebSocket
// un permiso para cada trozo de video: fuera de su pagina responde 403.
const SERVERS = ["voe.sx", "callistanise.com", "uqload.vc", "ok.ru", "streamtape.com", "m1xdrop.bz", "ghbrisk.com"];
const SPANISH = ["13109", "38"];
// La extension va en la ruta: los pixeles de estadisticas llevan la URL del video en su query.
const VIDEO_REQUEST = "^[^?#]+(\\.m3u8|\\.mpd|\\.mp4|/master\\.txt)|/get_video\\?";
// resolve tiene 75 s en total: caben tres capturas de 18 s.
const MAX_CAPTURES = 3;

// Como le fue a cada servidor la ultima vez: los que funcionaron van primero y los que fallaron
// al final. Se olvida en una hora, por si se recuperan.
const HEALTH_TTL = 60 * 60 * 1000;
const noteServer = (host, works) => kino.storage.set("server:" + host, works ? "ok" : "fail", { ttlMs: HEALTH_TTL });
const serverRank = (host) => ({ ok: 0, fail: 2 })[kino.storage.get("server:" + host)] ?? 1;

function mimeOf(url) {
  const path = url.split(/[?#]/)[0];
  if (/\.m3u8$|\/master\.txt$/i.test(path)) return "application/vnd.apple.mpegurl";
  if (/\.mpd$/i.test(path)) return "application/dash+xml";
  return /\.webm$/i.test(path) ? "video/webm" : "video/mp4";
}

const DELETED = /no longer available|has been deleted|can't find the (?:file|video)/i;

// ok.ru solo acepta el enlace si lo pide el mismo User-Agent que leyo la pagina.
const USER_AGENT = "Kino Doramasia";

// Un archivo borrado se nota en un segundo; en el navegador oculto agotaria los 18 s.
async function readServer(url) {
  let r, html;
  try {
    r = await kino.fetch(url, { timeoutMs: 5000, headers: { "User-Agent": USER_AGENT } });
    html = await r.text();
  } catch { return ""; /* que decida el navegador */ }
  if (r.status === 404 || r.status === 410 || DELETED.test(html)) throw kino.error("not_found", "archivo borrado");
  return html;
}

// Estos traen el video en su HTML, dentro de un script comprimido con "packer":
// eval(function(p,a,c,k,e,d){...}('codigo',base,total,'palabras'.split('|'))).
// m1xdrop tambien, pero su enlace solo vale para el navegador que abrio la pagina.
const IN_HTML = ["uqload.vc", "ghbrisk.com"];

// ok.ru lo trae en los datos de su reproductor, sin comprimir.
function okVideo(html) {
  const [, link] = /hlsManifestUrl\\?(?:"|&quot;):\\?(?:"|&quot;)(https:.+?)\\?(?:"|&quot;)/.exec(html) || [];
  if (!link) throw kino.error("not_found", "ok.ru no da el video: borrado o privado");
  return [{ url: link.replace(/\\+u0026/g, "&").replace(/&amp;/g, "&"), headers: { Referer: "https://ok.ru/", "User-Agent": USER_AGENT } }];
}

function unpack(html) {
  const [, code, base, , words] = /\}\('(.*)',\s*(\d+),\s*(\d+),\s*'(.*?)'\.split\('\|'\)/s.exec(html) || [];
  if (!code) return "";
  const table = words.split("|");
  const digit = (c) => (c >= "a" ? c.charCodeAt(0) - 87 : c >= "A" ? c.charCodeAt(0) - 29 : Number(c));
  return code.replace(/\b[0-9a-zA-Z]+\b/g, (w) => table[[...w].reduce((n, c) => n * base + digit(c), 0)] || w);
}

// Videos escritos en la pagina del servidor. Las rutas relativas se dejan fuera: las de ghbrisk
// llevan a trozos disfrazados de imagen.
function videosIn(html, url) {
  const isVideo = new RegExp(VIDEO_REQUEST, "i");
  const links = [...unpack(html).matchAll(/["'](?:https:)?(\/\/[^"'\s\\]+)/g)].map((m) => "https:" + m[1]);
  return links.filter((link) => isVideo.test(link)).map((link) => ({ url: link, headers: { Referer: new URL(url).origin + "/" } }));
}

// La mitad de los videos de ghbrisk estan en maquinas que no contestan, y Kino no cambia de copia
// cuando falla la conexion: se comprueba antes de entregarlos.
const CHECKED = /^https:\/\/[^/]+\.premilkyway\.com\//;
async function answers({ url, headers }) {
  if (!CHECKED.test(url)) return true;
  try {
    return (await kino.fetch(url, { timeoutMs: 5000, headers })).ok;
  } catch { return false; }
}

// Stream de un servidor; lanza si no da video. `page` es su HTML, si ya se estaba leyendo.
async function resolveServer(url, page = readServer(url)) {
  const html = await page;
  const host = new URL(url).host;
  let media = host === "ok.ru" && html ? okVideo(html) : IN_HTML.includes(host) ? videosIn(html, url) : [];
  if (!media.length) media = (await kino.browser.capture(url, { match: VIDEO_REQUEST, timeoutMs: 18000 })).media;
  // Sin los headers de la pagina (Referer, cookies) varios servidores responden 403.
  const copies = new Map(media.map((m) => [m.url, { url: m.url, mime: mimeOf(m.url), headers: m.headers }]));
  if (!copies.size) throw kino.error("unavailable", "la pagina no pidio video");
  const alive = await Promise.all([...copies.values()].map(answers));
  const working = [...copies.values()].filter((_, i) => alive[i]);
  if (!working.length) throw kino.error("network", "el servidor del video no contesta");
  // ghbrisk pide el mismo video como master.txt y .m3u8, y el primero a veces ya no existe.
  const [first, ...rest] = working.sort((a, b) => /\/master\.txt/.test(a.url) - /\/master\.txt/.test(b.url));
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
    if (!found.size || [...found.values()].some((s) => SERVERS.includes(s.host))) break;
  }
  return found;
}

// En peliculas el sitio da tres servidores y los cambia cada uno o dos minutos: se recuerdan un dia
// los que ya salieron, para que cada intento tenga mas donde elegir.
const LINKS_TTL = 24 * 60 * 60 * 1000;
async function movieServers(ref) {
  const movie = await movieDetail(ref);
  const key = "links:" + ref;
  const found = new Map(JSON.parse(kino.storage.get(key) || "[]").map((s) => [s.url, s]));
  addLinks(found, await movieLinks(ref, movie._id));
  try {
    kino.storage.set(key, JSON.stringify([...found.values()]), { ttlMs: LINKS_TTL });
  } catch { /* almacen lleno: solo se pierde la memoria */ }
  if (!found.size) {
    throw failure("noMovie", "pelicula sin enlaces: " + ref);
  }
  return found;
}

export const resolve = guarded(async (ref) => {
  // Copia alternativa que Kino pide despues: "<titulo>|<url del servidor>".
  const bar = ref.indexOf("|");
  if (bar !== -1) {
    try {
      return await resolveServer(ref.slice(bar + 1));
    } catch (e) {
      throw failure(videoNotice(e), `copia: ${e.code} ${e.message}`);
    }
  }

  const isMovie = ref.startsWith("peliculas/");
  const found = await (isMovie ? movieServers(ref) : episodeServers(ref));
  if (!found.size) throw failure("noEpisode", "capitulo sin enlaces: " + ref);

  const servers = [...found.values()].filter((s) => SERVERS.includes(s.host))
    .sort((a, b) => b.spanish - a.spanish || serverRank(a.host) - serverRank(b.host) || SERVERS.indexOf(a.host) - SERVERS.indexOf(b.host));
  const hosts = [...new Set([...found.values()].map((s) => s.host))].join(", ");
  if (!servers.length) throw failure(isMovie ? "rotating" : "unsupported", "sin servidor compatible: " + hosts);
  // Se leen todos a la vez para no ofrecer como copia un archivo borrado.
  const pages = new Map(servers.map((s) => [s.url, readServer(s.url)]));
  const deleted = new Set();
  for (const [url, page] of pages) page.catch(() => deleted.add(url));
  let captures = 0;
  let notice = "deleted";
  for (const [i, { url, host }] of servers.entries()) {
    if (captures >= MAX_CAPTURES) break;
    try {
      const stream = await resolveServer(url, pages.get(url));
      noteServer(host, true);
      return {
        ...stream,
        label: host,
        alternatives: [
          ...(stream.alternatives || []).map((copy) => ({ ...copy, label: host })),
          ...servers.slice(i + 1).filter((s) => !deleted.has(s.url)).map((s) => ({ label: s.host, ref: `${ref}|${s.url}` })),
        ].slice(0, 8),
      };
    } catch (e) {
      log(host, "fallo:", e.code, e.message);
      // Si hay varios motivos se cuenta el mas util: permiso, servidor caido y, solo si fueron todos, borrado.
      if (notice !== "browser" && e.code !== "not_found") notice = videoNotice(e);
      // Sin navegador oculto (o sin su permiso) aun sirven los que traen el video en su HTML.
      if (e.code === "browser_unavailable" || e.code === "not_allowed") continue;
      if (e.code !== "not_found") captures++;
      // Un archivo borrado o el navegador ocupado no dicen nada del servidor.
      if (e.code !== "not_found" && e.code !== "busy") noteServer(host, false);
    }
  }
  throw failure(isMovie && notice !== "browser" ? "rotating" : notice, "ningun servidor dio video: " + hosts);
});

// El enlace es https://embedshortener.co/e/<JWT>: su payload trae en base64 la URL real del servidor.
function decodeVideoLink(link) {
  const payload = link.slice(link.lastIndexOf("/") + 1).split(".")[1];
  return atob(JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).link);
}
