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
  soonSeries: ["not_found", "Este título aún no se ha estrenado. Podrás verlo aquí cuando Doramasia publique el primer capítulo."],
  noChapters: ["not_found", "Este título todavía no tiene capítulos para ver en Doramasia. Vuelve más adelante."],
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

async function getHtml(url, timeoutMs = 15000) {
  const r = await kino.fetch(url, { timeoutMs });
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
const TITLE_FIELDS = "__typename _id tmdb_id slug name name_es poster_path backdrop_path overview genres { name } labels { slug }";
const DORAMA_FIELDS = TITLE_FIELDS + " isTVShow first_air_date number_of_episodes number_of_episodes_online seasons { season_number status emision }";
const MOVIE_FIELDS = TITLE_FIELDS + " release_date commingSoon runtime";

// Kino corta la busqueda a los 15 s y lo demas a los 20: la espera termina antes para poder avisar.
async function api(query, variables, timeoutMs = 12000) {
  const r = await kino.fetch(API, {
    method: "POST",
    timeoutMs,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  // Con el servidor caido o una conexion rechazada llega una pagina HTML, no JSON.
  if (r.status === 403 || r.status === 429 || r.status >= 500) throw statusFailure(r.status, "catalogo");
  const answer = JSON.parse(await r.text());
  // Al limitar las consultas responde 200 y deja el dato en null, como si el titulo no existiera.
  if (answer.errors?.some((e) => /throttl|too many/i.test(e.message))) throw failure("crowded", "catalogo: demasiadas consultas");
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

const SOON = "Próximamente";
const isSoon = (item) => Boolean(item.badges?.includes(SOON));
const ADULT = "+18";
const isAdult = (item) => Boolean(item?.badges?.includes(ADULT));
// El sitio deja estos generos en ingles.
const GENRE_NAMES = { History: "Historia", War: "Bélica", Music: "Música", Talk: "Entrevistas", "TV Movie": "Película de TV" };
const LIVE_STATUS = ["EN_EMISION", "SUBIENDO"];

// Estado y capitulos disponibles, como los chips del sitio.
function badgesOf(d) {
  const adult = (d.labels || []).some((l) => l.slug === "18") ? [ADULT] : [];
  const online = d.number_of_episodes_online;
  if (d.commingSoon === true || online === 0) return [SOON, ...adult];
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
  const badges = badgesOf(d);
  const tmdb = Number(d.tmdb_id);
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
    genres: (d.genres || []).map((g) => GENRE_NAMES[g.name] || text(g.name)).filter(Boolean).slice(0, 5),
    badges,
    // Kino completa la ficha con TMDB: nota, reparto, direccion y clasificacion por edad.
    ids: tmdb > 0 ? { tmdb } : undefined,
    // Kino solo lo muestra con su codigo +18 desbloqueado.
    adult: badges.includes(ADULT) || undefined,
    runtimeMinutes: movie && d.runtime > 0 ? d.runtime : undefined,
  };
}

// Una temporada abre su dorama: su slug es el del dorama mas "-<numero>". Su id de TMDB no es el de la serie.
function seasonItem(s) {
  // La primera temporada no necesita el "1" que le pone el sitio.
  const title = s.season_number > 1 ? s.name_es : s.serie_name_es;
  return itemOf({ ...s, name: s.serie_name || s.name, name_es: title, slug: String(s.slug || "").replace(/-\d+$/, ""), tmdb_id: undefined });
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
// Los demas generos del catalogo: solo en los filtros.
const MORE_GENRES = [
  ["music", "Música"], ["documental", "Documental"], ["politica", "Política"], ["war", "Bélica"],
  ["tv-movie", "Película de TV"], ["western", "Western"], ["reality", "Reality"],
];
const COUNTRIES = [
  ["corea", "Corea"], ["japon", "Japón"], ["china", "China"], ["tailandia", "Tailandia"],
  ["taiwan", "Taiwán"], ["hong-kong", "Hong Kong"], ["filipinas", "Filipinas"], ["indonesia", "Indonesia"],
];
const SORTS = [
  ["POPULARITY_DESC", "Más populares"], ["RATING_DESC", "Mejor valoradas"],
  ["_ID_DESC", "Recién agregadas"], ["NAME_ASC", "De la A a la Z"],
];
const PAGE_SIZE = 30;

// Refs de lista: "doramas", "peliculas", "variedades", "emision", o con filtros: "doramas:romance" y, entera,
// "peliculas:comedia,romance:corea:2024:RATING_DESC". Es null si pide algo que no existe.
function parseList(ref) {
  const [section, genres = "", country = "", year = "", sort = ""] = String(ref).split(":");
  const list = { section, genres: genres.split(",").filter(Boolean), country, year, sort: sort || "_ID_DESC" };
  const known = (options, id) => options.some(([o]) => o === id);
  const valid = (section === "emision" || known(SECTIONS, section)) && list.genres.every((g) => known(GENRES, g) || known(MORE_GENRES, g))
    && (!country || known(COUNTRIES, country)) && /^(\d{4})?$/.test(year) && known(SORTS, list.sort);
  return valid ? list : null;
}

// La consulta de una lista: que se pide, con que filtro y en que orden.
function queryOf(ref) {
  const wanted = parseList(ref);
  if (!wanted) throw failure("gone", "seccion desconocida: " + ref);
  const { section, genres, country, year, sort } = wanted;
  const movies = section === "peliculas";
  const filter = { commingSoon: false, ...(genres.length ? { genreSlugs: genres } : {}), ...(country ? { country } : {}), ...(year ? { year } : {}) };
  if (section === "emision") filter.emision = true;
  else if (!movies) filter.isTVShow = section === "variedades";
  const [query, type, fields] = movies ? ["paginationMovie", "FilterMoviesInput", MOVIE_FIELDS] : ["paginationDorama", "FilterDoramasInput", DORAMA_FIELDS];
  return { query, type, fields, filter, sort };
}

function listItems(list) {
  uniqueItems(list.items).forEach(rememberCard);
  // Una serie anunciada pero sin capitulos no se puede ver todavia.
  return uniqueItems(list.items.filter((d) => d.number_of_episodes_online !== 0));
}

// Con `counted` llegan tambien cuantos titulos hay y cuantos de ellos son +18: gasta una consulta mas.
async function listPage(ref, page = 1, timeoutMs, limit = PAGE_SIZE, counted = false) {
  const { query, type, fields, filter, sort } = queryOf(ref);
  const { list, adults } = await api(`query($page: Int, $limit: Int, $filter: ${type}${counted ? `, $adult: ${type}` : ""}) { list: ${query}(page: $page, limit: $limit, sort: ${sort}, filter: $filter) { ${counted ? "count " : ""}pageInfo { hasNextPage } items { ${fields} } }${counted ? ` adults: ${query}(filter: $adult) { count }` : ""} }`,
    { page, limit, filter, ...(counted ? { adult: { ...filter, labelSlugs: ["18"] } } : {}) }, timeoutMs);
  return { items: listItems(list), more: list.pageInfo.hasNextPage, count: list.count || 0, adults: adults?.count || 0 };
}

// Varias listas en una sola peticion: Kino solo hace seis a la vez, y por separado las pestañas tardaban el triple.
// Cada fila enseña diez titulos; se piden mas por si hay +18 o sin estrenar que quitar.
const TAB_LIMIT = 20;
async function listRows(lists) {
  const asked = lists.map(({ ref }) => queryOf(ref));
  const found = await api(`query(${asked.map(({ type }, i) => `$f${i}: ${type}`).join(", ")}) {${asked.map(({ query, fields, sort }, i) => ` l${i}: ${query}(page: 1, limit: ${TAB_LIMIT}, sort: ${sort}, filter: $f${i}) { items { ${fields} } }`).join("")} }`,
    Object.fromEntries(asked.map(({ filter }, i) => ["f" + i, filter])));
  return lists.map((list, i) => ({ id: list.ref.replace(":", "-"), ...list, items: found["l" + i] ? listItems(found["l" + i]) : [] }));
}

// Fila de una lista; una que falla queda vacia y no tumba a las demas.
async function listRow(ref, title, genre, timeoutMs, limit) {
  try {
    return { id: ref.replace(":", "-"), title, ref, genre, items: (await listPage(ref, 1, timeoutMs, limit)).items.slice(0, PAGE_SIZE) };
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
  // Kino 1.3 avisa de una pelicula esperada en cuanto sale aqui: las que no se han estrenado no se listan.
  return [...uniqueItems(doramas.items), ...uniqueItems(movies.items).filter((i) => !isSoon(i))];
});

// ---------- home ----------
// Una pantalla puede necesitar la portada, las listas y las fichas, una tras otra, en sus 20 s.
const SITE_WAIT = 8000;
const LISTS_WAIT = 6000;
const CARDS_WAIT = 5000;
const PAGE_TTL = 10 * 60 * 1000;

// La ultima portada buena queda guardada: se usa si es reciente o si el sitio no responde.
// La clave cambio en la 1.7.2: las copias anteriores no dicen que titulos son +18.
const FRONT_KEY = "portada2";
const FRONT_TTL = 7 * 24 * 60 * 60 * 1000;
function readFront() {
  try {
    return JSON.parse(kino.storage.get(FRONT_KEY));
  } catch { return null; /* copia ilegible: se vuelve a pedir */ }
}
function keepFront(page) {
  try {
    kino.storage.set(FRONT_KEY, JSON.stringify({ at: Date.now(), page }), { ttlMs: FRONT_TTL });
  } catch (e) {
    log("portada sin guardar:", e.code || "", e.message);
  }
}

// Lo que la portada del sitio no trae de un titulo: sale de su ficha.
function fillItem(item, more) {
  if (!more) return item;
  // El año de la ficha es el del estreno de la serie: en una segunda temporada confunde.
  const year = item.year || (/ \d+$/.test(item.title) ? undefined : more.year);
  const badges = isAdult(more) && !isAdult(item) ? [...(item.badges || []).slice(0, 2), ADULT] : item.badges;
  return {
    ...item, year, badges, ids: item.ids || more.ids, adult: isAdult({ badges }) || undefined,
    overview: item.overview || more.overview, genres: item.genres?.length ? item.genres : more.genres,
  };
}

// La portada del sitio casi nunca dice que titulos son +18 ni su id de TMDB. Cada ficha gasta una de las
// 150 consultas por minuto de la API: primero se usa la copia guardada y despues se piden las que falten.
// Devuelve la portada y si se pudieron leer todas.
async function completeFront(page, kept, wait) {
  const listsOf = ({ stars, soon, rows }) => [...stars, ...soon, ...rows.flatMap((row) => row.items)];
  for (const item of kept ? listsOf(kept) : []) if (item.overview && !looked.has(item.ref)) looked.set(item.ref, item);
  const refs = listsOf(page).filter((i) => !i.ids).map((i) => i.ref);
  await lookUp(refs, wait);
  const fill = (items) => items.map((item) => fillItem(item, looked.get(item.ref)));
  return {
    page: { stars: fill(page.stars), soon: fill(page.soon), rows: page.rows.map((row) => ({ ...row, items: fill(row.items) })) },
    complete: refs.every((ref) => looked.has(ref)),
  };
}

// Una portada incompleta no se guarda, pero sirve un minuto: pedirla en cada llamada agotaria la API.
const RETRY_AFTER = 60 * 1000;
let partial = null;

async function frontPage(siteWait = SITE_WAIT, listsWait = LISTS_WAIT, cardsWait = CARDS_WAIT) {
  const kept = readFront();
  const age = kept ? Date.now() - kept.at : -1;
  if (age >= 0 && age < PAGE_TTL) return kept.page;
  if (partial && Date.now() - partial.at < RETRY_AFTER) return partial.page;
  // Una lista de 100 cuenta como una sola consulta y ahorra la mitad de las fichas.
  const moviesRow = listRow("peliculas", "Últimas películas", "peliculas", listsWait, 100);
  const airing = listRow("emision", "Doramas en emisión", "doramas", listsWait, 100);
  try {
    const [html, fresh] = await Promise.all([getHtml(BASE, siteWait), moviesRow, airing]);
    const movies = fresh.error ? kept?.page.rows.find((row) => row.id === fresh.id) || fresh : fresh;
    const { page, complete } = await completeFront(readSite(html, movies), kept?.page, cardsWait);
    if (movies.items.length && complete) keepFront(page);
    partial = complete ? null : { at: Date.now(), page };
    return page;
  } catch (e) {
    log("portada:", e.code || "", e.message, kept ? "- se usa la guardada" : "- se arma con las listas");
    return kept ? kept.page : listsPage(await moviesRow, await airing, e, listsWait);
  }
}

// La API esta en otro servidor: sin la web y sin copia guardada, sus listas sirven de portada.
async function listsPage(movies, airing, cause, wait) {
  const [doramas, shows] = await Promise.all([
    listRow("doramas", "Últimos doramas", "doramas", wait),
    listRow("variedades", "Últimos TV Shows", "entretenimiento", wait),
  ]);
  const rows = withItems([doramas, airing, movies, shows]);
  if (!rows.length) throw cause;
  return { rows, stars: doramas.items.filter((i) => i.backdrop).slice(0, MAX_STARS), soon: [] };
}

// La portada del sitio: el destacado y sus mismas filas, en su orden.
function readSite(html, movies) {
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
      badges: [`T${e.season_number} · Ep. ${e.episode_number}`, ...(isAdult(serie) ? [ADULT] : [])],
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
  // Una pagina de mantenimiento responde bien, pero no trae ninguna fila.
  if (!rows.some((row) => row !== movies)) throw failure("unreadable", "la portada llego sin filas");
  // En "Próximos estrenos" hay peliculas y temporadas mezcladas.
  const soon = uniqueItems(upcoming, (d) => (d.__typename === "Season" ? seasonItem(d) : itemOf(d)));
  return { rows, stars: uniqueItems(featured), soon };
}

// Con una copia de hoy no hace falta apurar los 20 s de Kino: si el sitio tarda, se usa la copia.
const DAY_MS = 24 * 60 * 60 * 1000;
function quickFront() {
  const kept = readFront();
  return kept && Date.now() - kept.at < DAY_MS ? frontPage(PIECE_SITE_WAIT, PIECE_LISTS_WAIT, PIECE_LISTS_WAIT) : frontPage();
}

export const home = guarded(async () => {
  return (await quickFront()).rows;
});

// ---------- seccion propia ----------
const TABS = [{ id: "inicio", label: "Inicio" }, ...SECTIONS.map(([id, label]) => ({ id, label })), { id: "calendario", label: "Calendario" }];
const TAB_GENRES = {
  doramas: ["romance", "comedia", "fantasia", "accion", "misterio", "thriller"],
  peliculas: ["romance", "comedia", "drama", "accion", "terror"],
  variedades: ["music", "comedia", "drama"],
};
const genreName = (slug) => [...GENRES, ...MORE_GENRES].find(([g]) => g === slug)?.[1];
// Filas con puesto: la portada trae la de tendencias y cada seccion la suya. Se piden algunos de mas por si
// hay +18 que quitar.
const isTop = (row) => row.id === "tendencias" || row.id === "top";
const TOP_SPARE = 16;
const topTen = (rows) => rows.map((row) => (isTop(row) ? { ...row, items: row.items.slice(0, 10) } : row));

function heroOf(item) {
  if (!item) return undefined;
  return { title: item.title, image: item.backdrop || item.poster, text: item.overview?.slice(0, 300) };
}

// ---------- calendario ----------
const WEEK = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const addDays = (date, days) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
// Dia del aparato, como "2026-12-31": se compara con las fechas del sitio, que no llevan hora.
const dateKey = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, "0")).join("-");

const AIRING_FIELDS = DORAMA_FIELDS.replace("status emision", "status emision pause emision_days");
async function airingSeries(timeoutMs) {
  const page = (n) => `paginationDorama(page: ${n}, limit: 100, sort: _ID_DESC, filter: { emision: true }) { items { ${AIRING_FIELDS} } }`;
  const { list, next } = await api(`query { list: ${page(1)} next: ${page(2)} }`, undefined, timeoutMs);
  return [...list.items, ...(next?.items || [])];
}

// Cuando toca una serie, o null si no se espera nada de ella. El sitio deja "en emision" series ya completas
// y otras abandonadas: una por semana es lo mas lento que se emite, con ocho semanas de margen.
function planOf(d, now) {
  const item = itemOf(d);
  const seasons = d.seasons || [];
  const season = [...seasons].reverse().find((s) => s.emision);
  const { number_of_episodes: total, number_of_episodes_online: online } = d;
  if (!item || !season || season.pause || (total && online >= total)) return null;
  // La fecha es la de la primera temporada: en las siguientes no dice nada.
  const premiere = seasons.length === 1 ? text(d.first_air_date) : undefined;
  const sinceWeeks = premiere ? (now - new Date(premiere)) / WEEK_MS : 0;
  if (sinceWeeks > (online ? (total || 52) + 8 : 4)) return null;
  const days = season.emision_days || [];
  return {
    item, premiere, online, serieId: d._id, season: season.season_number, several: seasons.length > 1, daily: days.includes("A Diario"),
    days: days.map((day) => WEEK.indexOf(day)).filter((n) => n >= 0),
  };
}

// Si a una serie le faltan capitulos por salir. Una en pausa los sigue debiendo; una abandonada, no.
function stillAiring(d, now) {
  const seasons = d.seasons || [];
  if (d.number_of_episodes && d.number_of_episodes_online >= d.number_of_episodes) return false;
  const season = [...seasons].reverse().find((s) => s.emision);
  return season ? Boolean(season.pause || planOf(d, now)) : seasons.some((s) => LIVE_STATUS.includes(s.status));
}

// Filas del calendario y, de cada serie, que dias sale.
async function calendarPage() {
  const now = new Date();
  const plans = (await airingSeries()).map((d) => planOf(d, now)).filter(Boolean);
  // Una serie que se estrena mas adelante no toca todavia.
  const itemsOn = (date, wanted) => plans.filter((p) => wanted(p) && (!p.premiere || p.premiere <= dateKey(date))).map((p) => p.item);
  const week = WEEK.map((_, i) => addDays(now, i));
  const rows = [
    ...week.map((date, i) => {
      const day = date.getDay();
      const name = WEEK[day].toLowerCase();
      return { id: "dia-" + day, title: i > 1 ? WEEK[day] : `${i ? "Mañana" : "Hoy"}, ${name}`, items: itemsOn(date, (p) => !p.daily && p.days.includes(day)) };
    }),
    { id: "diario", title: "A diario", items: itemsOn(now, (p) => p.daily) },
    { id: "sin-dia", title: "Sin día fijo", items: itemsOn(week[6], (p) => !p.daily && !p.days.length) },
  ];
  return { stars: [], rows: filledRows(rows, "calendario"), plans: new Map(plans.map(({ item, days, daily }) => [item.id, { days, daily }])) };
}

const startPage = ({ rows, stars, soon }) => ({ stars, rows: withItems([...rows, { id: "proximos", title: "Próximos estrenos", items: soon }]) });
const starsOf = (tab, rows) => (rows.find((row) => row.id === tab) || rows[0]).items.filter((i) => i.backdrop && !isSoon(i));

// Destacados y filas de una pestaña: los usan la seccion y la pantalla propia.
async function tabPage(tab) {
  if (tab === "calendario") return calendarPage();
  if (tab === "inicio") return startPage(await frontPage());
  const kind = { doramas: "doramas", peliculas: "peliculas", variedades: "entretenimiento" }[tab];
  const [top, ...lists] = await listRows([
    { ref: tab + "::::POPULARITY_DESC", title: "Top 10 más populares", genre: kind },
    { ref: tab, title: tab === "variedades" ? "Todas las variedades" : "Más recientes", genre: kind },
    ...(tab === "doramas" ? [{ ref: "emision", title: "En emisión", genre: kind }] : []),
    ...TAB_GENRES[tab].map((slug) => ({ ref: `${tab}:${slug}`, title: genreName(slug), genre: kind })),
  ]);
  const rows = filledRows([{ ...top, id: "top", ref: undefined, items: top.items.slice(0, TOP_SPARE) }, ...lists], tab);
  return { stars: starsOf(tab, rows), rows };
}

const tabOf = (tab) => (TABS.some((t) => t.id === tab) ? tab : "inicio");

export const section = guarded(async ({ tab }) => {
  const chosen = tabOf(tab);
  const { stars, rows } = await tabPage(chosen);
  const featured = chosen === "inicio" ? withItems([{ id: "destacados", title: "Destacados", items: stars }]) : [];
  return { tabs: TABS, tab: chosen, hero: heroOf(stars.find((i) => !isAdult(i))), rows: [...featured, ...(chosen === "inicio" ? rows : topTen(rows))] };
});

// ---------- pantalla propia ----------
// La misma portada dibujada por el plugin: es la unica forma de tener el logo en la barra.
const MAX_STARS = 6;
// Las filas no caben en el estado de la pantalla (64 KB): se guardan aqui y el estado solo dice cual ver.
const pages = new Map();

// Las pestañas quedan tambien en el almacen: al volver a entrar se ven al momento, aunque sean viejas, y se ponen al
// dia despues. La de Inicio sale de la portada guardada; el calendario no se guarda, porque cambia cada dia.
const TAB_KEY = "pestana:";
const keepsTab = (tab) => tab !== "inicio" && tab !== "calendario";
function keepTab(tab, rows) {
  try {
    // El almacen admite 256 KB en total: cada titulo va una vez aunque salga en varias filas, con el texto que se enseña.
    const items = {};
    for (const i of rows.flatMap((row) => row.items)) items[i.ref] = i.overview ? { ...i, overview: shorten(i.overview, isSoon(i) ? 300 : 160) } : i;
    const slim = rows.map((row) => ({ ...row, items: row.items.map((i) => i.ref) }));
    kino.storage.set(TAB_KEY + tab, JSON.stringify({ at: Date.now(), rows: slim, items }), { ttlMs: FRONT_TTL });
  } catch (e) {
    log("pestaña sin guardar:", tab, e.code || "", e.message);
  }
}
function restoreTab(tab) {
  if (tab === "calendario") return;
  try {
    const kept = tab === "inicio" ? readFront() : JSON.parse(kino.storage.get(TAB_KEY + tab));
    if (!kept) return;
    if (tab === "inicio") pages.set(tab, { page: { ...startPage(kept.page), kept: true }, at: kept.at });
    else {
      const rows = kept.rows.map((row) => ({ ...row, items: row.items.map((ref) => kept.items[ref]) }));
      pages.set(tab, { page: { stars: starsOf(tab, rows), rows, full: rows }, at: kept.at });
    }
  } catch { /* copia ilegible: se vuelve a pedir */ }
}

// A medianoche el calendario ya no vale: "hoy" es otro dia.
const sought = new Set();
const readyPage = (tab) => {
  if (!pages.has(tab) && !sought.has(tab)) {
    sought.add(tab);
    restoreTab(tab);
  }
  const kept = pages.get(tab);
  return kept && (tab !== "calendario" || dateKey(new Date(kept.at)) === dateKey(new Date())) ? kept : undefined;
};
const isFresh = (tab) => Date.now() - (readyPage(tab)?.at ?? 0) < PAGE_TTL;

async function loadPage(tab) {
  if (isFresh(tab)) return readyPage(tab).page;
  const page = await tabPage(tab);
  pages.set(tab, { page, at: Date.now() });
  return page;
}

// Con la pantalla ya abierta, un temporizador trae de una en una las pestañas que faltan, para que abran al momento, y
// pone al dia la que se esta viendo. La que falla se deja un rato, y con dos se para: no hay red.
const failedAt = new Map();
const justFailed = (tab) => Date.now() - (failedAt.get(tab) ?? 0) < PAGE_TTL;
function nextTab(current) {
  const left = TABS.map(({ id }) => id).filter((id) => !justFailed(id));
  if (TABS.length - left.length > 1) return undefined;
  return left.find((id) => !readyPage(id)) || left.find((id) => id === current && !isFresh(id));
}
// Kino atiende las llamadas de una en una y no cierra ninguna hasta que acaban sus peticiones: una pulsacion esperaria a
// la carga. Por eso solo se carga cuando la persona lleva un momento sin pulsar.
const AHEAD = { ms: 1000, event: "adelantar" };
const IDLE = 2500;
let pressedAt = 0;
async function loadAhead(current) {
  if (Date.now() - pressedAt < IDLE) return null;
  const tab = nextTab(current);
  try {
    if (reviewDue()) await reviewFinished();
    else if (tab) {
      // La vieja se sigue viendo hasta que la nueva esta completa.
      const page = await tabPage(tab);
      await fillPage(tab, page);
      pages.set(tab, { page, at: Date.now() });
    }
  } catch (e) {
    if (tab) failedAt.set(tab, Date.now());
    log("adelantar", tab, "fallo:", e.code || "", e.message);
  }
  // Se dibuja otra vez solo al terminar: pone lo nuevo y quita el temporizador.
  return nextTab(current) || reviewDue() ? null : { state: { ahead: Date.now() } };
}

// Recorta al final de una frase si queda bastante texto; si no, en una palabra completa.
function shorten(value, max) {
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max);
  const end = cut.lastIndexOf(". ");
  return end >= max * 0.6 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "") + "…";
}

function starCard(item) {
  return {
    type: "heroCard", title: item.title, text: item.overview && shorten(item.overview, 160),
    image: item.backdrop?.replace("/w780/", "/w1280/") || item.poster,
    buttons: [{ type: "ElevatedButton", icon: "play", labelText: "Ver ahora", onPressed: openTitle(item) }],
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

function pageNodes(tab, { stars, rows, picker }) {
  const cards = stars.slice(0, MAX_STARS).map(starCard);
  return [
    ...(cards.length ? [{ type: "PageView", key: "destacados-" + tab, autoPlayMs: 7000, children: cards }] : []),
    ...picker,
    ...railsOf(tab, rows),
  ];
}

// Kino con modo inmersivo: sin barra, con el logo y las pestañas sobre la imagen de la portada.
const STAGE_HEIGHT = { compact: 480, expanded: 400 };

function coverPage(item) {
  const { id, title } = item;
  const facts = item.facts?.join(" · ") || [...(item.badges || []), ...(item.genres || [])].slice(0, 4).join("  ·  ");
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
          { type: "ElevatedButton", icon: "play", labelText: "Ver ahora", onPressed: openTitle(item) },
        ],
      },
    ],
  };
}

// El TabBar de Kino puede pintar su propio fondo; estas pestañas son solo texto. La raya va encima del recuadro: en la TV
// Kino lo dibuja alrededor de todo lo que ocupa la pestaña. Al pulsar, la raya cambia sin esperar al plugin. La barra
// de carga solo sale si la pestaña no esta lista: si lo esta, seria un destello.
function tabLink({ id, label }, chosen, event = "tab") {
  const key = (event === "tab" ? "ir-" : event + "-") + id;
  const on = id === chosen;
  return {
    type: "Stack", key, height: 40, borderRadius: "medium",
    onTap: { event, arg: id, ...(event === "tab" && !on ? { ui: [{ hide: "raya-" + chosen }, { show: "raya-" + id }, ...(readyPage(id) ? [] : [{ show: "cargando" }])] } : {}) },
    children: [
      { type: "Text", text: label, style: "h5", maxLines: 1, opacity: on ? 1 : 0.75, padding: { start: 12, end: 12, top: 4 } },
      { type: "Divider", key: event === "tab" ? "raya-" + id : undefined, color: "primary", hidden: !on, positioned: { left: 12, right: 12, bottom: 4 } },
    ],
  };
}
const LOADING_BAR = { type: "LinearProgressIndicator", key: "cargando", hidden: true };

// Los siete dias desde hoy, y una frase si en el elegido no toca nada. Para un Kino sin tarjetas propias.
function dayPicker(day, rows) {
  const today = new Date().getDay();
  const days = WEEK.map((_, i) => (today + i) % 7).map((n, i) => ({ id: String(n), label: i ? WEEK[n].slice(0, 3) : "Hoy" }));
  return [
    { type: "SingleChildScrollView", key: "dias", direction: "horizontal", children: [{ type: "Row", gap: 4, padding: { start: 8, end: 8 }, children: days.map((d) => tabLink(d, String(day), "dia")) }] },
    ...(rows.some((row) => row.id === "dia-" + day) ? []
      : [{ type: "Text", text: nothingOn(day), style: "p", margin: { start: 16 } }]),
  ];
}
const onDay = (day) => (day === new Date().getDay() ? "hoy" : "el " + WEEK[day].toLowerCase());
const nothingOn = (day) => `No hay capítulos previstos para ${onDay(day)}.`;
const dayOf = (state) => (state.day >= 0 && state.day <= 6 && state.day !== null ? Number(state.day) : new Date().getDay());
// Del calendario solo se ve el dia elegido, con lo que no tiene un dia concreto debajo.
const dayRows = (tab, rows, day) => (tab === "calendario" ? rows.filter((row) => !row.id.startsWith("dia-") || row.id === "dia-" + day) : rows);

// `view` trae lo que se dibuja bajo la portada; es null mientras carga o si fallo.
function immersiveScreen(tab, view, failed, { device, insets, caps }) {
  const tv = device === "tv";
  const top = (insets?.top || 0) + (tv ? 16 : 4);
  const links = { type: "SingleChildScrollView", key: "pestanas", direction: "horizontal", children: [{ type: "Row", gap: 4, children: TABS.map((t) => tabLink(t, tab)) }] };
  const search = { type: "IconButton", icon: "search", labelText: "Buscar en Doramasia", onPressed: { go: { search: { q: "" } } } };
  // La esquina derecha queda libre: ahi dibuja Kino su boton de cerrar.
  const header = tv
    ? [{ type: "Row", gap: 16, crossAxisAlignment: "center", positioned: { top, left: 16, right: 72 }, children: [LOGO_IMAGE, { ...links, flex: 1 }, search] }]
    : [
      { type: "Row", crossAxisAlignment: "center", positioned: { top, left: 16, right: 56 }, children: [LOGO_IMAGE, { type: "Spacer", flex: 1 }, search] },
      { ...links, positioned: { top: top + 48, left: 8, right: 0 } },
    ];
  const stars = failed ? [] : view?.stars.slice(0, MAX_STARS) || [];
  let stage = { type: "SizedBox", height: 160, fill: true };
  if (stars.length) stage = { type: "PageView", key: "destacados-" + (view.key || tab), autoPlayMs: 7000, children: stars.map(coverPage) };
  else if (!view && !failed && tab !== "calendario") stage = { type: "Skeleton", shape: "block", height: STAGE_HEIGHT, fill: true };
  const below = failed ? failedNodes(failed) : view ? [...view.picker, ...view.nodes] : SKELETON.slice(1);
  const side = view?.cards && !failed ? 0 : 16;
  return {
    type: "Scaffold", immersive: true,
    ...(view?.cards && caps.includes("lifecycle") ? { lifecycle: { show: "show" } } : {}),
    ...(view?.back ? { onBack: view.back } : {}),
    ...(view?.cards && (nextTab(tab) || reviewDue()) ? { every: AHEAD } : {}),
    body: {
      type: "SingleChildScrollView", key: "cuerpo-" + (view?.key || tab),
      children: [
        { type: "Stack", fill: true, children: [stage, ...header, { ...LOADING_BAR, positioned: { top: top + (tv ? 44 : 88), left: 16, right: 16 } }] },
        { type: "Column", fill: true, gap: 24, padding: { start: side, end: side, top: 16, bottom: 48 }, children: below },
        ...(view?.popups || []),
      ],
    },
  };
}

// ---------- filas de la portada inmersiva ----------
// Las comparten el celular y la TV. En la TV cada tarjeta lleva ademas `focusData`.
const FIRST_ROWS = ["destacados", "tendencias", "episodios", "proximos", "peliculas"];
const ROW_TITLES = { tendencias: "Top 10 en tendencia", episodios: "Nuevos capítulos", peliculas: "Películas" };
// Una pantalla admite 600 nodos y cada tarjeta usa 5 o 6.
const ROW_CARDS = 10;
const DAY_CARDS = 24; // el calendario dibuja tres filas como mucho

// Fichas pedidas aparte, por ref. El servidor rechaza una consulta con 30 titulos; con 10 responde.
const looked = new Map();
function rememberCard(item) {
  // La portada no dice que serie es una variedad: tambien se guarda por su slug.
  for (const ref of item.kind === "movie" ? [item.ref] : [item.ref, item.id]) looked.set(ref, item);
}
let crowdedAt = 0;
async function lookUp(refs, wait = CARDS_WAIT) {
  // Tras un rechazo por exceso de consultas se deja libre la API para lo que abra la persona.
  if (Date.now() - crowdedAt < RETRY_AFTER) return;
  const missing = [...new Set(refs)].filter((ref) => !looked.has(ref));
  const groups = [];
  for (let i = 0; i < missing.length; i += 10) groups.push(missing.slice(i, i + 10));
  await Promise.all(groups.map(async (group) => {
    try {
      const found = await api("query {" + group.map((ref, i) => {
        const [query, fields] = ref.startsWith("peliculas/") ? ["detailMovie", MOVIE_FIELDS] : ["detailDorama", DORAMA_FIELDS];
        return ` t${i}: ${query}(filter: { slug: ${JSON.stringify(ref.slice(ref.indexOf("/") + 1))} }) { ${fields} }`;
      }).join("") + " }", undefined, wait);
      group.forEach((ref, i) => looked.set(ref, found["t" + i] ? itemOf(found["t" + i]) : null));
    } catch (e) {
      if (e.code === "rate_limited") crowdedAt = Date.now();
      log("fichas:", e.code || "", e.message);
    }
  }));
}

// Filas de una pestaña, con la sinopsis que la portada del sitio no trae.
async function fullPage(tab) {
  const page = readyPage(tab)?.page || await loadPage(tab);
  return page.full || fillPage(tab, page);
}
async function fillPage(tab, page) {
  let rows = page.rows;
  if (tab === "inicio") {
    const all = [...(page.stars.length ? [{ id: "destacados", title: "Destacados", items: page.stars }] : []), ...rows];
    const first = FIRST_ROWS.map((id) => all.find((row) => row.id === id)).filter(Boolean);
    rows = [...first, ...all.filter((row) => !first.includes(row))].map((row) => ({ ...row, title: ROW_TITLES[row.id] || row.title }));
  }
  rows = withItems(rows.map((row) => ({ ...row, items: row.items.filter((i) => i.backdrop || i.poster).slice(0, tab === "calendario" ? DAY_CARDS : isTop(row) ? TOP_SPARE : ROW_CARDS) })));
  // A una portada guardada no le faltan fichas: lo que no trae, el sitio no lo tiene.
  if (!page.kept) await lookUp(rows.flatMap((row) => row.items).filter((i) => !i.overview).map((i) => i.ref));
  page.full = rows.map((row) => ({ ...row, items: row.items.map((item) => fillItem(item, looked.get(item.ref))) }));
  if (keepsTab(tab)) keepTab(tab, page.full);
  return page.full;
}

const isCount = (badge) => / ep\.$/.test(badge);
const isChapter = (badge) => /^T\d+ · Ep\. /.test(badge);
const genresOf = (item) => (item.genres || []).slice(0, 2);

// La linea bajo el nombre: un solo dato util, segun la fila.
function cardNote(item) {
  const badges = item.badges || [];
  const chapter = badges.find(isChapter);
  if (chapter) return chapter.replace("T", "Temporada ").replace("Ep.", "Capítulo");
  const genres = genresOf(item).join(" · ");
  if (isSoon(item)) return [SOON, genresOf(item)[0]].filter(Boolean).join(" · ");
  if (item.kind === "movie") return [item.year, item.runtimeMinutes && item.runtimeMinutes + " min"].filter(Boolean).join(" · ") || genres;
  return badges.find(isCount) || badges[0] || genres;
}

// Lo que se ve arriba mientras la tarjeta tiene el foco. El texto va siempre: si falta, Kino deja el anterior.
function focusOf({ ref, kind, id, title, adult, ...item }) {
  const facts = item.facts || [item.year, ...genresOf(item), item.runtimeMinutes && item.runtimeMinutes + " min", ...(item.badges || []).filter((b) => !isChapter(b))];
  const lines = [facts.filter(Boolean).join(" · "), !item.brief && item.overview && shorten(item.overview, 160)].filter(Boolean);
  return {
    backdrop: item.backdrop?.replace("/w780/", "/w1280/") || item.poster,
    title: title.slice(0, 200), subtitle: lines.join("\n").slice(0, 300) || "Doramasia", ref, kind, id, adult,
  };
}

const openTitle = ({ ref, kind, id, title, adult }) => ({ go: { title: { ref, kind, id, title, ...(adult ? { adult } : {}) } } });
// La ficha de Kino presenta un titulo sin estrenar como un error: se explica antes de abrirla.
// En la TV se anota la tarjeta abierta: al volver, Kino pondria el foco en la primera.
function pressCard(item, key) {
  if (isSoon(item)) return { event: "soon", arg: item.ref };
  return key ? { event: "abrir", arg: JSON.stringify({ key, ...openTitle(item) }) } : openTitle(item);
}

async function soonAnswer(tab, ref) {
  const item = (await fullPage(tab)).flatMap((row) => row.items).find((i) => i.ref === ref && isSoon(i));
  if (!item) return null;
  // Una temporada nueva de una serie que ya tiene capitulos: hay algo que ver.
  const serie = looked.get(ref);
  if (serie && !isSoon(serie)) return openTitle(item);
  const when = item.kind === "movie" ? "Podrás verla aquí cuando Doramasia la publique." : "Podrás verla aquí cuando Doramasia publique el primer capítulo.";
  return {
    dialog: {
      title: item.title,
      body: [`Esta ${item.kind === "movie" ? "película" : "serie"} aún no se ha estrenado. ${when}`, item.overview && shorten(item.overview, 300)].filter(Boolean).join("\n\n"),
      buttons: [{ label: "Entendido", variant: "primary" }],
    },
  };
}

// `lines`: renglones para el nombre.
function wideCard(item, key, tv, lines = 1) {
  const note = item.note ?? cardNote(item);
  const bar = item.fraction > 0;
  return {
    type: "Stack", key, width: 200, borderRadius: "medium", onTap: pressCard(item, tv && key), ...(tv ? { focusData: focusOf(item) } : {}),
    ...(item.hold ? { onLongPress: { event: "mantener", arg: JSON.stringify({ ...item.hold, title: item.title }) } } : {}),
    children: [
      { type: "Image", url: item.backdrop || item.poster, alt: item.title, width: 200, aspect: "16:9", fit: "cover", focus: item.backdrop ? "center" : "top" },
      { type: "Image", url: SHADE_BOTTOM, fit: "cover", positioned: { left: 0, right: 0, bottom: 0, height: (bar ? 88 : 76) + (lines - 1) * 20 } },
      { type: "Text", text: item.title, style: "label", bold: true, maxLines: lines, positioned: { left: 10, right: 10, bottom: (note ? 27 : 8) + (bar ? 9 : 0) } },
      ...(note ? [{ type: "Text", text: note, style: "caption", maxLines: 1, positioned: { left: 10, right: 10, bottom: bar ? 16 : 7 } }] : []),
      ...(bar ? [{ type: "LinearProgressIndicator", value: item.fraction, positioned: { left: 10, right: 10, bottom: 8 } }] : []),
    ],
  };
}

// Caratula entera con su puesto detras. Sin `aspect`, Kino dibuja toda imagen en 16:9 aunque se le de el alto.
// El toque va en la tarjeta, no en la caratula. En la TV el nombre ya sale arriba.
// El ancho y el alto de una caja solo pueden ser los de la escala de Kino (160, 200, 240...).
function topCard(item, key, index, tv) {
  const ten = index === 9;
  const number = ten ? 126 : 80;
  return {
    type: "Stack", key, width: ten ? 200 : 160, height: tv ? 160 : 200, onTap: pressCard(item, tv && key), ...(tv ? { focusData: focusOf(item) } : {}),
    children: [
      { type: "Image", url: TOP_NUMBERS[index], alt: String(index + 1), fit: "contain", aspect: `${number}:118`, positioned: { left: 0, top: 38, width: number } },
      { type: "Image", url: item.poster || item.backdrop, alt: item.title, fit: "cover", aspect: "2:3", borderRadius: "medium", positioned: { right: 0, top: 0, width: 104 } },
      ...(tv ? [] : [{ type: "Text", text: item.title, style: "caption", maxLines: 2, positioned: { right: 0, top: 162, width: 104 } }]),
    ],
  };
}

const moreCard = (onTap, key) => ({
  type: "Stack", key, width: 200, borderRadius: "medium", color: "surface", onTap,
  children: [
    { type: "Image", url: SHADE_BOTTOM, width: 200, aspect: "16:9", fit: "cover" },
    { type: "Text", text: "Ver más", style: "label", bold: true, textAlign: "center", positioned: { left: 10, right: 10, top: 44 } },
  ],
});

const cardKey = (tab, row, item) => `${tab}-${row.id}-${item.id}`;

function cardRow(tab, row, tv) {
  const side = tv ? 48 : 16;
  const cards = isTop(row)
    ? row.items.map((item, i) => topCard(item, cardKey(tab, row, item), i, tv))
    : row.items.map((item) => wideCard(item, cardKey(tab, row, item), tv));
  // "Ver mas" de un genero lo aplica como filtro; las demas filas abren la lista de Kino.
  const slug = FILTERS[tab] && row.ref?.startsWith(tab + ":") ? row.ref.slice(tab.length + 1) : null;
  if (row.ref) cards.push(moreCard(slug ? { event: "genero", arg: slug } : { go: { browse: { ref: row.ref, title: row.title } } }, `${tab}-${row.id}-mas`));
  // En la TV, sin hueco bajo el titulo: al subir a una fila Kino deja 20 dp sobre la tarjeta, y con mas el titulo
  // quedaba cortado y la siguiente tecla de subir solo terminaba de desplazar.
  return {
    type: "Column", fill: true, gap: tv ? 0 : 4,
    children: [
      { type: "Text", text: row.title, style: tv ? "label" : "h5", bold: true, margin: { start: side } },
      { type: "SingleChildScrollView", key: `${tab}-${row.id}`, direction: "horizontal", children: [{ type: "Row", gap: 12, padding: { start: side, end: side, top: tv ? 0 : 4, bottom: 4 }, children: cards }] },
    ],
  };
}

// Todas a la vista, sin deslizar de lado: las series de un dia y los resultados de un filtro.
function cardGrid(tab, row, { tv = false, lines = 1 } = {}) {
  const side = tv ? 48 : 16;
  const cards = row.items.map((item) => {
    const { width, ...card } = wideCard(item, cardKey(tab, row, item), tv, lines);
    const [{ width: photoWidth, ...photo }, ...rest] = card.children;
    return { ...card, fill: true, children: [{ ...photo, fill: true }, ...rest] };
  });
  return {
    type: "Column", fill: true, gap: 8, padding: { start: side, end: side },
    children: [
      ...(row.title ? [{ type: "Text", text: row.title, style: tv ? "label" : "h5", bold: true }] : []),
      { type: "GridView", key: `${tab}-${row.id}`, columns: tv ? 4 : { compact: 2, medium: 3, expanded: 4 }, gap: 12, children: cards },
    ],
  };
}

// ---------- filtros ----------
// Lo que ofrece cada seccion, segun su catalogo (2027-01-01): `main` lleva imagen y cantidad, `quick` va en la
// franja y `old` son los años anteriores a 2000 con algun titulo.
const FILTERS = {
  peliculas: {
    label: "Películas", one: "película", many: "películas", all: "todas las", which: "las películas que los cumplen todos", none: "Ninguna película cumple todo lo que elegiste.",
    main: ["drama", "romance", "comedia", "accion", "thriller", "fantasia", "terror", "misterio"],
    rest: ["crimen", "aventura", "ciencia-ficcion", "music", "history", "familia", "documental", "war", "animacion", "politica", "tv-movie", "western"],
    quick: ["romance", "comedia", "accion", "terror", "drama", "thriller", "fantasia"],
    countries: COUNTRIES, since: 2000, old: [1999, 1998, 1996, 1993, 1986, 1976, 1964, 1957],
  },
  doramas: {
    label: "Doramas", one: "dorama", many: "doramas", all: "todos los", which: "los doramas que los cumplen todos", none: "Ningún dorama cumple todo lo que elegiste.",
    main: ["drama", "romance", "comedia", "misterio", "fantasia", "crimen", "ciencia-ficcion", "accion"],
    rest: ["thriller", "aventura", "familia", "history", "music", "politica", "animacion", "terror", "reality", "war", "documental"],
    quick: ["romance", "comedia", "fantasia", "misterio", "accion", "drama", "crimen"],
    countries: COUNTRIES, since: 2000, old: [1999],
  },
  variedades: {
    label: "Variedades", one: "programa", many: "programas", all: "todos los", which: "los programas que los cumplen todos", none: "Ningún programa cumple todo lo que elegiste.",
    main: ["reality", "music", "comedia", "drama", "aventura", "romance", "documental", "misterio"],
    rest: ["accion", "familia", "thriller", "crimen", "ciencia-ficcion", "animacion"],
    quick: ["reality", "music", "comedia", "drama", "aventura", "romance", "documental"],
    countries: COUNTRIES.slice(0, 5), since: 2015, old: [],
  },
};
const GENRE_IMAGES = {
  drama: "/uLvs7YQqvuJdV01SovIsSKuTRPo.jpg", romance: "/2pN0sa8cIzopAFG28zvZSnm5sLI.jpg", comedia: "/hn7oqr6RVqr3u6dcGoPRPi4jj1m.jpg",
  accion: "/fY3lD0jM5AoHJMunjGWqJ0hRteI.jpg", thriller: "/9K39idcJKYZNKCwMbsQCmOCJPzY.jpg", fantasia: "/zMrk2G3XsnfYKiIp1NEfdtvDyBH.jpg",
  terror: "/ewJZb1YgHkEsWqXwotA4xt3nwVY.jpg", misterio: "/foc0hOprAdNpk1auscKqtipMtT5.jpg", crimen: "/z5v9pz0h5R2rzmk9HuboODMhzQp.jpg",
  "ciencia-ficcion": "/ac9qFnVrUzhzMjEW2sAiyPDce8w.jpg", reality: "/jBSVXYrIRgKWtwRcDB9WXjh4ZHG.jpg", music: "/lHupHyCG7t4xcJKA60WRpzzYRkR.jpg",
  aventura: "/9cWVvA1Z5i1q27hO3nwpDOHO7yD.jpg", documental: "/5rGsuTXGdFdytDwXSPUBcOiTasE.jpg",
};
const FILTER_EVENTS = ["genero", "elegir", "quitar", "limpiar", "orden", "mas", "panel", "ver", "decada", "atras"];

// El filtro del estado: `picks` son pares ["g" | "c" | "y", valor] en el orden en que se eligieron.
function filterOf(tab, state) {
  if (!FILTERS[tab]) return null;
  const { picks, sort, pages } = state.filter || {};
  return { picks: Array.isArray(picks) ? picks : [], sort: sort || SORTS[0][0], pages: pages || 1 };
}
const picked = (filter, kind) => filter.picks.filter(([k]) => k === kind).map(([, value]) => value);
const isPicked = (filter, kind, value) => filter.picks.some(([k, v]) => k === kind && v === value);
const onlyGenre = ({ picks }) => picks.length === 1 && picks[0][0] === "g";
const pickName = ([kind, value]) => (kind === "g" ? genreName(value) : kind === "c" ? COUNTRIES.find(([c]) => c === value)?.[1] : value) || value;
// Varios generos a la vez; pais y año, uno solo: el nuevo sustituye al anterior.
function togglePick(picks, kind, value) {
  if (picks.some(([k, v]) => k === kind && v === value)) return picks.filter(([k, v]) => k !== kind || v !== value);
  return [...picks.filter(([k]) => k === "g" || k !== kind), [kind, value]];
}
// El mismo ref sirve de consulta, de clave de la copia en memoria y de destino de "Ver más".
const filterRef = (tab, filter) => [tab, picked(filter, "g").sort().join(","), picked(filter, "c")[0], picked(filter, "y")[0], filter.sort].map((part) => part || "").join(":");

// Dos tandas: con 80 tarjetas de 5 nodos y el panel abierto todavia se cabe en los 600 de una pantalla.
const RESULT_PAGE = 40;
const RESULT_PAGES = 2;
const found = new Map();
async function findTitles(ref, pages) {
  let kept = found.get(ref);
  if (kept && Date.now() - kept.at >= PAGE_TTL) kept = null;
  for (let page = (kept?.pages || 0) + 1; page <= Math.min(pages, RESULT_PAGES) && (page === 1 || kept.more); page++) {
    const next = await listPage(ref, page, undefined, RESULT_PAGE, page === 1);
    const items = new Map([...(kept?.items || []), ...next.items].filter((i) => i.backdrop || i.poster).map((i) => [i.id, i]));
    kept = { items: [...items.values()], more: next.more, pages: page, at: kept?.at || Date.now(), count: kept?.count ?? next.count, adults: kept?.adults ?? next.adults };
    found.set(ref, kept);
  }
  return kept;
}
// Lo que se puede ver de un resultado. Con la lista entera se cuentan los titulos: el sitio incluye en su
// cantidad series anunciadas que aun no tienen capitulos.
function shown(result, unlocked) {
  const items = allowed(result.items, unlocked);
  const total = result.more ? Math.max(items.length, result.count - (unlocked === true ? 0 : result.adults)) : items.length;
  return { items, total, more: result.more && total > items.length };
}

// Cuantos titulos tiene cada genero con imagen. Solo adorna el panel: si falla, sale sin cantidades.
const counts = new Map();
async function countGenres(tab) {
  if (counts.has(tab)) return;
  const query = tab === "peliculas" ? "paginationMovie" : "paginationDorama";
  const base = "commingSoon: false" + (tab === "peliculas" ? "" : `, isTVShow: ${tab === "variedades"}`);
  const one = (key, slug, more = "") => ` ${key}: ${query}(page: 1, limit: 1, filter: { ${base}, genreSlugs: ["${slug}"]${more} }) { count }`;
  try {
    const { main } = FILTERS[tab];
    const data = await api("query {" + main.map((slug, i) => one("n" + i, slug) + one("a" + i, slug, ', labelSlugs: ["18"]')).join("") + " }", undefined, 4000);
    counts.set(tab, new Map(main.map((slug, i) => [slug, { count: data["n" + i].count, adults: data["a" + i].count }])));
  } catch (e) {
    log("cantidades:", e.code || "", e.message);
  }
}

const howMany = (tab, n) => `${n} ${n === 1 ? FILTERS[tab].one : FILTERS[tab].many}`;

// Las decadas empiezan en el año actual del aparato.
function decadesOf({ since, old }) {
  const now = new Date().getFullYear();
  const decades = [];
  for (let from = now - (now % 10); from + 9 >= since; from -= 10) {
    const [first, last] = [Math.max(from, since), Math.min(from + 9, now)];
    decades.push([first === last ? String(first) : `${first}-${String(last).slice(2)}`, Array.from({ length: last - first + 1 }, (_, i) => String(last - i))]);
  }
  return old.length ? [...decades, ["Antes", old.map(String)]] : decades;
}

// Boton plano de la franja y del panel.
function chip(key, label, onTap, { active, tv, icon, end, ...style } = {}) {
  return {
    type: "Row", key, height: tv ? 48 : 40, padding: { start: 12, end: 12 }, gap: 8, borderRadius: "medium", crossAxisAlignment: "center", mainAxisAlignment: "center",
    background: active ? "primary" : "surface", onTap, ...style,
    children: [...(icon ? [{ type: "Icon", name: icon }] : []), { type: "Text", text: label, style: "label", bold: active || undefined, maxLines: 1 }, ...(end ? [{ type: "Icon", name: end }] : [])],
  };
}
const sideScroll = (key, children, side) => ({ type: "SingleChildScrollView", key, direction: "horizontal", children: [{ type: "Row", gap: 8, padding: { start: side, end: side, top: 4, bottom: 4 }, children }] });

// La franja con "Filtrar" y los generos rapidos o, con varios filtros, cada uno con su aspa.
function filterBar(tab, filter, { tv, lead }) {
  const { quick } = FILTERS[tab];
  const { picks } = filter;
  const several = picks.length > 0 && !onlyGenre(filter);
  // En la TV el titulo de arriba sigue al foco: la franja enseña el primero de la lista.
  const focus = tv && lead ? { focusData: focusOf(lead) } : {};
  // Con resultados, en la TV el orden ocupa la derecha y caben cinco. El elegido siempre se ve.
  const fits = tv && picks.length ? quick.slice(0, 5) : quick;
  const genres = onlyGenre(filter) && !fits.includes(picks[0][1]) ? [picks[0][1], ...fits].slice(0, fits.length + Number(!tv)) : fits;
  const chips = [
    chip("filtrar", several ? (tv ? `Filtrar · ${picks.length}` : String(picks.length)) : "Filtrar", { event: "panel" }, { active: several, tv, icon: "tune", ...(tv && !picks.length ? { autofocus: true } : {}), ...focus }),
    ...(several
      ? [
        ...picks.map(([k, v]) => chip(`quitar-${k}-${v}`, pickName([k, v]), { event: "quitar", arg: `${k}:${v}` }, { tv, end: "close", ...focus })),
        ...(tv ? [chip("quitar-todos", "Quitar todos", { event: "limpiar" }, { tv, ...focus })] : []),
      ]
      : genres.map((slug) => chip("genero-" + slug, genreName(slug), { event: "genero", arg: slug }, { active: isPicked(filter, "g", slug), tv, ...focus }))),
  ];
  const strip = sideScroll("franja", chips, tv ? 48 : 16);
  if (!tv) return { picker: [strip] };
  // Sin desplazamiento: dentro de uno, la tecla de subir se salta la franja y va a "Ver ahora".
  if (!picks.length) return { strip: { type: "Row", gap: 8, padding: { start: 48, end: 48, top: 4, bottom: 4 }, children: chips } };
  const left = several ? { ...strip, flex: 1 } : { type: "Row", flex: 1, gap: 8, padding: { start: 48, top: 4, bottom: 4 }, children: chips };
  return { strip: { type: "Row", gap: 8, crossAxisAlignment: "center", children: [left, { type: "Row", padding: { end: 48 }, children: [sortChip(filter, true, focus)] }] } };
}

const sortChip = (filter, tv, more) => chip("orden", SORTS.find(([id]) => id === filter.sort)[1], { ui: [{ open: "ordenar" }] }, { tv, end: "expand_more", ...more });
// Anclado al boton, en la TV ocupa todo el ancho y no recibe el foco.
const sortMenu = (filter, tv) => ({
  type: "popup", kind: "menu", key: "ordenar", ...(tv ? { title: "Ordenar por" } : { anchor: "orden" }),
  items: SORTS.map(([id, label]) => ({ label, ...(id === filter.sort ? { icon: "check" } : {}), onTap: "orden", arg: id })),
});

// ---------- panel de filtros ----------
function genreTile(tab, slug, filter, { tv, unlocked, first }) {
  const on = isPicked(filter, "g", slug);
  const total = filter.picks.length ? null : counts.get(tab)?.get(slug);
  const side = { left: 12, right: 40 };
  return {
    type: "Stack", key: "elegir-g-" + slug, height: tv ? 80 : 64, fill: true, borderRadius: "medium", color: "surface", onTap: { event: "elegir", arg: "g:" + slug }, ...(first ? { autofocus: true } : {}),
    ...(on ? { border: { width: 3, color: "primary" } } : {}),
    children: [
      { type: "Image", url: image(GENRE_IMAGES[slug], "w300"), alt: "", fit: "cover", focus: "top", positioned: { top: 0, left: 0, right: 0, bottom: 0 } },
      { type: "Image", url: SHADE_BOTTOM, alt: "", fit: "cover", positioned: { top: 0, left: 0, right: 0, bottom: 0 } },
      { type: "Text", text: genreName(slug), style: "label", bold: true, maxLines: 1, positioned: { ...side, bottom: total ? 24 : 8 } },
      ...(total ? [{ type: "Text", text: howMany(tab, total.count - (unlocked === true ? 0 : total.adults)), style: "caption", maxLines: 1, positioned: { ...side, bottom: 6 } }] : []),
      ...(on ? [{ type: "Icon", name: "check", color: "primary", positioned: { top: 8, right: 8 } }] : []),
    ],
  };
}

// Las piezas del panel, iguales en el celular y en la TV: cada uno las coloca a su manera.
function panelParts(tab, filter, state, { tv, unlocked, result }) {
  const set = FILTERS[tab];
  const option = (kind, value, label, style) => chip(`elegir-${kind}-${value}`, label, { event: "elegir", arg: `${kind}:${value}` }, { active: isPicked(filter, kind, value), height: 40, padding: 4, ...style });
  const decades = decadesOf(set);
  const year = picked(filter, "y")[0];
  const chosen = decades[state.decade] ? state.decade : Math.max(0, decades.findIndex(([, years]) => years.includes(year)));
  const seen = result && shown(result, unlocked);
  const empty = Boolean(seen && !seen.items.length && !seen.more);
  return {
    hint: empty ? set.none : `Con varios géneros, verás ${set.which}.`,
    tiles: { type: "GridView", key: "panel-generos", columns: tv ? 4 : 2, gap: 8, children: set.main.map((slug, i) => genreTile(tab, slug, filter, { tv, unlocked, first: !i })) },
    rest: { type: "GridView", key: "panel-mas", columns: tv ? 6 : 2, gap: 8, children: set.rest.map((slug) => option("g", slug, genreName(slug), { fill: true })) },
    countries: set.countries.map(([id, label]) => option("c", id, label, tv ? { flex: 1, padding: 0 } : { width: 96 })),
    decades: decades.map(([label], i) => ({
      type: "Column", key: "decada-" + i, padding: { start: 8, end: 8, top: 4, bottom: 4 }, onTap: { event: "decada", arg: String(i) }, borderRadius: "small",
      children: [{ type: "Text", text: label, style: "label", bold: i === chosen || undefined, ...(i === chosen ? { color: "primary" } : { opacity: 0.75 }) }],
    })),
    years: decades[chosen][1].map((y) => option("y", y, y, { width: 64 })),
    // Lo que hace el boton principal: ver los resultados o deshacer lo ultimo si no hay ninguno.
    done: !filter.picks.length ? `Ver ${set.all} ${set.many}` : empty ? `Quitar «${pickName(filter.picks.at(-1))}»` : seen ? "Ver " + howMany(tab, seen.total) : "Ver " + set.many,
    empty,
  };
}

// El panel ocupa la pantalla: la hoja de Kino no admite un boton fijo y en la TV es un cajon lateral. "Atrás" lo
// cierra y conserva lo elegido.
const panelDone = (p) => ({ type: "ElevatedButton", key: "ver", labelText: p.done, onPressed: p.empty ? { event: "quitar", arg: "" } : "ver" });
const panelHeading = (label) => ({ type: "Text", text: label, style: "label", bold: true, opacity: 0.75 });

function phonePanel(tab, filter, p) {
  const inset = (node) => ({ type: "Column", fill: true, padding: { start: 16, end: 16 }, children: [node] });
  return {
    type: "Scaffold", onBack: "atras",
    appBar: {
      type: "AppBar", mergeWithKinoBar: true, dense: true, divider: false,
      leading: { type: "IconButton", icon: "close", labelText: "Cerrar filtros", onPressed: "ver" },
      title: "Filtrar " + FILTERS[tab].many,
      actions: filter.picks.length ? [{ type: "IconButton", key: "limpiar", icon: "delete", labelText: "Limpiar filtros", onPressed: "limpiar" }] : [],
    },
    body: {
      type: "Column", fill: true,
      children: [
        {
          type: "SingleChildScrollView", key: "panel", flex: 1, gap: 12, padding: { bottom: 16 },
          children: [
            inset({ type: "Text", text: p.hint, style: "caption" }),
            inset(p.tiles),
            inset(panelHeading("País")), sideScroll("panel-paises", p.countries, 16),
            inset(panelHeading("Año")), sideScroll("panel-decadas", p.decades, 8),
            sideScroll("panel-anios", p.years, 16),
            inset(panelHeading("Más géneros")), inset(p.rest),
          ],
        },
        { type: "Column", fill: true, padding: { start: 16, end: 16, top: 12, bottom: 16 }, children: [{ ...panelDone(p), fill: true }] },
      ],
    },
  };
}

function tvPanel(tab, filter, p) {
  return {
    type: "Scaffold", immersive: true, onBack: "atras",
    body: {
      type: "SingleChildScrollView", key: "panel", padding: { start: 48, end: 48, top: 16, bottom: 8 }, gap: 8,
      children: [
        {
          type: "Row", gap: 16, crossAxisAlignment: "center", padding: { end: 48 },
          children: [
            { type: "Column", flex: 1, gap: 0, children: [{ type: "Text", text: "Filtrar " + FILTERS[tab].many, style: "h3" }, { type: "Text", text: p.hint, style: "caption" }] },
            { ...panelDone(p), width: 240 },
          ],
        },
        p.tiles, p.rest,
        panelHeading("País"), { type: "Row", gap: 8, children: p.countries },
        { type: "Row", gap: 8, crossAxisAlignment: "center", children: [panelHeading("Año"), ...p.decades] },
        {
          type: "Row", gap: 8, children: [
            ...p.years, { type: "Spacer", flex: 1 },
            ...(filter.picks.length ? [chip("limpiar", "Limpiar", { event: "limpiar" }, { height: 40, width: 120 })] : []),
          ],
        },
      ],
    },
  };
}

// ---------- resultados ----------
// Los generos filtrados van primero en los datos del titulo. `brief`: en la TV arriba solo cabe esa linea.
function resultItem(item, filter) {
  const wanted = picked(filter, "g").map(genreName);
  const genres = [...(item.genres || [])].sort((a, b) => wanted.includes(b) - wanted.includes(a)).slice(0, 2);
  const facts = [item.year, ...genres, item.runtimeMinutes && item.runtimeMinutes + " min", ...(item.badges || [])].filter(Boolean);
  return { ...item, facts, brief: true };
}

async function filterView(tab, filter, state, { tv, unlocked }) {
  const ref = filterRef(tab, filter);
  let result = null;
  let missed = null;
  if (filter.picks.length) {
    try {
      // Tras un fallo no se insiste en cada dibujo: lo repite la persona.
      result = state.missed === ref ? found.get(ref) : await findTitles(ref, filter.pages);
    } catch (e) {
      missed = noticeText(e);
    }
  }
  if (state.panel) {
    const parts = panelParts(tab, filter, state, { tv, unlocked, result });
    return { panel: (tv ? tvPanel : phonePanel)(tab, filter, parts) };
  }
  const { items, total, more } = result ? shown(result, unlocked) : { items: [] };
  const list = items.map((item) => resultItem(item, filter));
  const side = tv ? 48 : 16;
  const last = filter.picks.at(-1);
  const title = `${FILTERS[tab].label} · ${filter.picks.map(pickName).join(" · ")}`;
  const nodes = [];
  if (!result) nodes.push({ type: "Column", fill: true, gap: 12, padding: { start: side, end: side }, children: failedNodes(missed || "Revisa tu conexión y vuelve a intentarlo.") });
  else if (!list.length && !more) {
    nodes.push({
      type: "Column", fill: true, gap: 12, padding: { start: side, end: side }, crossAxisAlignment: "center",
      children: [
        { type: "emptyState", icon: "filter_list", title: `No hay ${FILTERS[tab].many} con estos filtros`, text: FILTERS[tab].none },
        {
          type: "Row", gap: 8, children: [
            chip("quitar-ultimo", `Quitar «${pickName(last)}»`, { event: "quitar", arg: "" }, { active: true, tv, autofocus: true }),
            ...(filter.picks.length > 1 ? [chip("quitar-vacio", "Quitar todos", { event: "limpiar" }, { tv })] : []),
          ],
        },
      ],
    });
  } else {
    // En el celular el genero activo puede quedar fuera de la vista en la franja.
    const count = { type: "Text", text: howMany(tab, total), style: tv ? "label" : "h5", bold: true };
    nodes.push(tv ? { ...count, margin: { start: side } } : { type: "Row", crossAxisAlignment: "center", padding: { start: side, end: side }, children: [{ type: "Column", flex: 1, gap: 0, children: [count, ...(onlyGenre(filter) ? [{ type: "Text", text: pickName(filter.picks[0]), style: "caption" }] : [])] }, sortChip(filter, false)] });
    const grid = cardGrid(tab, { id: "resultado", items: list }, { tv, lines: 2 });
    // Al cerrar el panel el foco se queda sin sitio: va al primer resultado.
    if (tv && list.length) grid.children.at(-1).children[0].autofocus = true;
    nodes.push(grid);
    if (more) {
      const onPressed = result.pages < RESULT_PAGES ? { event: "mas" } : { go: { browse: { ref, title } } };
      nodes.push({ type: "Button", variant: "secondary", key: "ver-mas", labelText: "Ver más", onPressed, alignSelf: "center" });
    }
  }
  const bar = filterBar(tab, filter, { tv, lead: list[0] });
  return {
    cards: true, stars: [], nodes, first: list[0], compact: true, key: `${tab}-${ref.replace(/[:,]+/g, "-")}${tv && filter.pages > 1 ? "-" + filter.pages : ""}`, back: "atras",
    ...bar, popups: result && list.length ? [sortMenu(filter, tv)] : [],
  };
}

// El foco lo pone `autofocus` en cada pantalla: si la respuesta pide otro, Kino vuelve a el al regresar de una ficha.
async function filterAnswer({ name, arg, state, tv, unlocked }) {
  const tab = tabOf(state.tab);
  const now = filterOf(tab, state);
  if (!now) return null;
  const [kind, value] = String(arg || "").split(":");
  if (name === "decada") return { state: { decade: Number(arg) } };
  if (name === "panel") {
    if (!now.picks.length) await countGenres(tab);
    return { state: { panel: true, decade: null } };
  }
  if (name === "ver" || (name === "atras" && state.panel)) return { state: { panel: null } };
  if (name === "mas") {
    const ref = filterRef(tab, now);
    try {
      const before = shown(await findTitles(ref, now.pages), unlocked).items.length;
      const next = shown(await findTitles(ref, now.pages + 1), unlocked).items[before];
      return { state: { filter: { ...now, pages: now.pages + 1 }, opened: tv && next ? cardKey(tab, { id: "resultado" }, next) : null } };
    } catch (e) {
      return { toast: noticeText(e) };
    }
  }

  let { picks, sort } = now;
  if (name === "genero" && parseList(`${tab}:${arg}`)) picks = onlyGenre(now) && isPicked(now, "g", arg) ? [] : [["g", arg]];
  else if (name === "elegir" && ["g", "c", "y"].includes(kind) && value) picks = togglePick(picks, kind, value);
  else if (name === "quitar") picks = kind ? picks.filter(([k, v]) => k !== kind || v !== value) : picks.slice(0, -1);
  else if (name === "limpiar" || name === "atras") picks = [];
  else if (name === "orden" && SORTS.some(([id]) => id === arg)) sort = arg;
  if (!picks.length) {
    // El panel vuelve a mostrar las cantidades.
    if (state.panel) await countGenres(tab);
    return { state: { filter: null, missed: null } };
  }
  const filter = { picks, sort, pages: 1 };
  const ref = filterRef(tab, filter);
  try {
    await findTitles(ref, 1);
    return { state: { filter, missed: null } };
  } catch (e) {
    return { state: { filter, missed: ref }, toast: noticeText(e) };
  }
}

// ---------- vista del calendario ----------
const TUNING_KEY = "calendario";
const TUNING = { mine: false, daily: true, list: false };
function readTuning() {
  try {
    return { ...TUNING, ...JSON.parse(kino.storage.get(TUNING_KEY)) };
  } catch { return TUNING; /* copia ilegible: lo de siempre */ }
}
// `arg` es el ajuste y, si no viene de un interruptor, su valor: "mine" o "mine:0".
function tuneCalendar(arg, value, state) {
  const [name, fixed] = String(arg).split(":");
  if (!(name in TUNING)) return null;
  const on = fixed === undefined ? value === true : fixed === "1";
  try {
    kino.storage.set(TUNING_KEY, JSON.stringify({ ...readTuning(), [name]: on }));
  } catch (e) {
    return { toast: noticeText(e) };
  }
  return { state: { tuned: Date.now(), inputs: { ...state.inputs, ["ajuste-" + name]: on } } };
}

const PLURAL_DAYS = ["domingos", "lunes", "martes", "miércoles", "jueves", "viernes", "sábados"];
const fromMonday = (day) => (day + 6) % 7;
// "Sale los lunes y martes", "Sale de lunes a viernes", "Sale a diario".
function whenOf({ days, daily } = { days: [] }) {
  if (daily) return "Sale a diario";
  const sorted = [...days].sort((a, b) => fromMonday(a) - fromMonday(b));
  if (!sorted.length) return "Sin día fijo";
  if (sorted.length === 7) return "Sale todos los días";
  const last = sorted.at(-1);
  if (sorted.length > 2 && fromMonday(last) - fromMonday(sorted[0]) === sorted.length - 1) return `Sale de ${WEEK[sorted[0]].toLowerCase()} a ${WEEK[last].toLowerCase()}`;
  const names = sorted.map((d) => PLURAL_DAYS[d]);
  return "Sale los " + (names.length > 1 ? names.slice(0, -1).join(", ") + " y " : "") + names.at(-1);
}

function dayCell({ day, date, mine, total, lead }, chosen, tv) {
  const on = day === chosen;
  const name = day === new Date().getDay() ? "Hoy" : WEEK[day].slice(0, 3);
  // Kino pinta el texto segun el fondo; el punto necesita su propio color.
  const mark = { type: "Stack", color: on ? "onPrimary" : "secondary", borderRadius: "full", children: [] };
  const box = { type: "Stack", key: "dia-" + day, height: tv ? 48 : 64, borderRadius: "medium", background: on ? "primary" : "surface", onTap: { event: "dia", arg: String(day) } };
  if (tv) {
    const series = total === 1 ? "1 serie" : total + " series";
    return {
      ...box, width: 96,
      ...(lead ? { focusData: { ...focusOf(lead), subtitle: `${[`${day === new Date().getDay() ? "Hoy, " : ""}${WEEK[day].toLowerCase()}`.replace(/^./, (c) => c.toUpperCase()), series].join(" · ")}\n${shorten(lead.overview || lead.facts.join(" · "), 160)}` } } : {}),
      children: [
        { type: "Text", text: `${name} ${date.getDate()}`, style: "label", bold: true, maxLines: 1, positioned: { left: 12, top: 4, right: 20 } },
        { type: "Text", text: series, style: "caption", maxLines: 1, positioned: { left: 12, top: 25, right: 4 } },
        ...(mine ? [{ ...mark, positioned: { right: 10, top: 10, width: 8, height: 8 } }] : []),
      ],
    };
  }
  return {
    ...box, flex: 1,
    children: [
      { type: "Column", fill: true, crossAxisAlignment: "center", positioned: { left: 0, right: 0, top: 6 }, children: [{ type: "Text", text: name, style: "caption", maxLines: 1 }, { type: "Text", text: String(date.getDate()), style: "h5", bold: true, maxLines: 1 }] },
      ...(mine ? [{ type: "Row", mainAxisAlignment: "center", positioned: { left: 0, right: 0, bottom: 5, height: 7 }, children: [{ type: "Stack", width: 16, height: 16, children: [{ ...mark, positioned: { left: 4, top: 0, width: 7, height: 7 } }] }] }] : []),
    ],
  };
}

// Una serie en la vista de lista, con las letras de sus dias. Las seguidas del mismo color van en un solo texto.
function dayLine(item, key, chosen) {
  const runs = [];
  for (const day of [1, 2, 3, 4, 5, 6, 0]) {
    const look = !item.days.includes(day) ? "off" : day === chosen ? "now" : "on";
    const letter = "DLMXJVS"[day];
    if (runs.at(-1)?.look === look) runs.at(-1).text += "  " + letter;
    else runs.push({ look, text: letter });
  }
  return {
    type: "Row", key, fill: true, gap: 12, crossAxisAlignment: "center", borderRadius: "medium", onTap: pressCard(item),
    children: [
      { type: "Image", url: item.backdrop || item.poster, alt: item.title, width: 120, aspect: "16:9", fit: "cover", borderRadius: "medium" },
      {
        type: "Column", flex: 1, gap: 4, children: [
          { type: "Text", text: item.title, style: "label", bold: true, maxLines: 1 },
          { type: "Text", text: item.note, style: "caption", maxLines: 1, opacity: 0.75 },
          { type: "Row", gap: 8, children: runs.map(({ look, text: letters }) => ({ type: "Text", text: letters, style: "caption", ...(look === "off" ? { opacity: 0.5 } : { bold: true, ...(look === "now" ? { color: "primary" } : {}) }) })) },
        ],
      },
    ],
  };
}

function tuningPopup(tuning, tv) {
  const options = [...(tv ? [] : [["list", "Ver como lista, con los días de cada serie"]]), ["mine", "Solo las mías"], ["daily", "Mostrar las que salen a diario"]];
  return {
    type: "popup", kind: tv ? "dialog" : "sheet", key: "ajustes", title: "Ajustar el calendario",
    children: [{ type: "Column", fill: true, gap: 8, children: options.map(([name, label]) => ({ type: "Switch", key: "ajuste-" + name, labelText: label, value: tuning[name], onChanged: { event: "ajuste", arg: name } })) }],
    ...(tv ? { buttons: [{ label: "Listo", variant: "primary" }] } : {}),
  };
}

async function calendarView(rows, plans, day, tv) {
  const tuning = readTuning();
  // Sin permiso para ver lo que se sigue, el calendario sale igual.
  const follows = await followedNow().catch((e) => {
    log("calendario: sin series propias:", e.code || "", e.message);
    return () => false;
  });
  const dressed = new Map();
  const dress = (item) => {
    if (!dressed.has(item.id)) {
      const plan = plans?.get(item.id);
      const mine = follows(item);
      const note = item.badges?.find(isCount) || "Aún sin capítulos";
      dressed.set(item.id, { ...item, mine, note, days: plan?.days || [], facts: [mine && "La sigues", whenOf(plan), item.genres?.[0], note].filter(Boolean) });
    }
    return dressed.get(item.id);
  };
  const itemsOf = (id) => {
    const items = (rows.find((row) => row.id === id)?.items || []).map(dress).sort((a, b) => b.mine - a.mine);
    return tuning.mine ? items.filter((i) => i.mine) : items;
  };
  const now = new Date();
  const week = WEEK.map((_, i) => addDays(now, i)).map((date) => {
    const items = itemsOf("dia-" + date.getDay());
    return { day: date.getDay(), date, total: items.length, mine: items.some((i) => i.mine), lead: items[0] };
  });
  const today = itemsOf("dia-" + day);
  const mine = today.filter((i) => i.mine);
  const others = today.filter((i) => !i.mine);
  const when = onDay(day);
  const daily = tuning.daily ? itemsOf("diario") : [];
  const loose = itemsOf("sin-dia");
  const side = tv ? 48 : 16;

  const big = [{ id: "mias", title: "Tuyas, " + when, items: mine }, { id: "otras", title: `${mine.length ? "También" : "Toca"} ${when}`, items: others }];
  const small = [{ id: "diario", title: "A diario", items: daily }, { id: "sin-dia", title: "Sin día fijo", items: loose }];
  const draw = (row) => {
    if (tv) return cardRow("calendario", row, true);
    if (!tuning.list) return cardGrid("calendario", row);
    return {
      type: "Column", fill: true, gap: 12, padding: { start: side, end: side },
      children: [{ type: "Text", text: row.title, style: "h5", bold: true }, ...row.items.map((item) => dayLine(item, cardKey("calendario", row, item), day))],
    };
  };
  const nothing = {
    type: "Column", fill: true, gap: 8, padding: { start: side, end: side },
    children: tuning.mine
      ? [
        { type: "Text", text: `Nada tuyo ${when}`, style: "h5", bold: true },
        { type: "Text", text: "Los días con un punto tienen algo que sigues.", style: "p" },
        chip("mostrar-todas", "Mostrar todas", { event: "ajuste", arg: "mine:0" }, { tv, alignSelf: "start" }),
      ]
      : [{ type: "Text", text: nothingOn(day), style: "p" }],
  };
  const nodes = [...(today.length ? withItems(big).map(draw) : [nothing]), ...withItems(small).map((row) => cardRow("calendario", row, tv))];
  const tune = (onTv) => chip("ajustar", "Ajustar", { ui: [{ open: "ajustes" }] }, { tv: onTv, icon: "settings" });
  const shared = { cards: true, nodes, popups: [tuningPopup(tuning, tv)], first: today[0] || daily[0] || loose[0] || week.find((d) => d.lead)?.lead };
  const cells = week.map((d) => dayCell(d, day, tv));
  if (tv) return { ...shared, stars: [], strip: { type: "Row", gap: 8, padding: { start: 48, end: 48, top: 4, bottom: 4 }, children: [...cells, { type: "Spacer", flex: 1 }, tune(true)] } };
  const views = [["Todas", false], ["Solo las mías", true]].map(([label, on]) => chip("ver-" + (on ? "mias" : "todas"), label, { event: "ajuste", arg: "mine:" + Number(on) }, { active: tuning.mine === on }));
  return {
    ...shared,
    stars: (today.length ? today : [...daily, ...loose]).slice(0, MAX_STARS),
    picker: [{
      type: "Column", fill: true, gap: 12, padding: { start: 16, end: 16 },
      children: [{ type: "Row", fill: true, gap: 4, children: cells }, { type: "Row", fill: true, gap: 8, children: [...views, { type: "Spacer", flex: 1 }, tune(false)] }],
    }],
  };
}
// ---------- piezas para el Inicio y el widget del celular ----------
// Kino corta `homeSection` a los 8 s: menos espera que en las pantallas propias.
const PIECE_SITE_WAIT = 4500;
const PIECE_LISTS_WAIT = 2500;
// Cada seccion del manifiesto muestra una fila de la portada.
const PIECES = { capitulos: "episodios", top: "tendencias", emision: "emision", peliculas: "peliculas" };

export const homeSection = guarded(async ({ id, tab }) => {
  const { rows, stars } = await frontPage(PIECE_SITE_WAIT, PIECE_LISTS_WAIT, PIECE_LISTS_WAIT);
  if (id === "portada") {
    const cards = stars.filter((i) => i.backdrop && !isAdult(i)).slice(0, MAX_STARS).map((item) => ({ ...starCard(item), height: 480 }));
    return cards.length ? { root: { type: "PageView", key: "portada", autoPlayMs: 7000, children: cards } } : null;
  }
  const row = rows.find((r) => r.id === PIECES[id]);
  const items = (row?.items || []).filter((i) => (i.backdrop || i.poster) && !isSoon(i) && !isAdult(i)).slice(0, ROW_CARDS);
  if (!items.length) return null;
  // El nombre de la seccion lo escribe Kino: solo se usa la fila de tarjetas.
  const [, root] = cardRow(tab, { ...row, items }, false).children;
  // El texto va sobre la foto: blanco tambien cuando Kino usa un tema claro.
  if (id !== "top") {
    for (const card of root.children[0].children) {
      for (const node of card.children) if (node.type === "Text") node.color = "#FFFFFF";
    }
  }
  return { root };
});

// El widget de Android se ve sin abrir Kino: nada marcado como +18.
export const widget = guarded(async () => {
  const { rows } = await quickFront();
  const row = rows.find((r) => r.id === "episodios") || rows[0];
  return {
    title: ROW_TITLES[row.id] || row.title,
    items: row.items.filter((i) => !isAdult(i) && !isSoon(i)).slice(0, 6).map((item) => ({
      title: item.title.slice(0, 60), subtitle: cardNote(item)?.slice(0, 60) || undefined,
      image: item.poster, backdrop: item.backdrop, ref: item.ref, kind: item.kind,
    })),
  };
});

// ---------- portada de TV ----------
// Al estilo de las apps de TV: el fondo, el titulo y el texto siguen a la tarjeta con el foco. Lo hace
// Kino con `focusData` y `focusSlot`, sin llamar al plugin.
// `view.strip` es una franja (dias o generos) entre el texto y las filas; con `view.compact` el texto se encoge
// y las filas suben, para ver dos completas.
function tvScreen(tab, view, failed, caps) {
  const lead = view?.first;
  const first = lead ? focusOf(lead) : null;
  const strip = !failed && view?.strip;
  const compact = Boolean(strip && view.compact);
  const below = failed ? [{ type: "Column", fill: true, gap: 12, padding: { start: 48, end: 48 }, children: failedNodes(failed) }]
    : view ? view.nodes
      : [{ type: "Row", gap: 12, padding: { start: 48, end: 48, top: 32 }, children: [1, 2, 3, 4].map(() => ({ type: "Skeleton", shape: "card", flex: 1 })) }];
  const full = { top: 0, left: 0, right: 0, bottom: 0 };
  return {
    type: "Scaffold", immersive: true,
    ...(caps.includes("lifecycle") ? { lifecycle: { show: "show" } } : {}),
    ...(view?.back ? { onBack: view.back } : {}),
    ...(view && (nextTab(tab) || reviewDue()) ? { every: AHEAD } : {}),
    body: {
      type: "Column", fill: true,
      children: [{
        type: "Stack", fill: true, flex: 1, minHeight: 480,
        children: [
          ...(first ? [
            { type: "Image", focusSlot: "backdrop", url: first.backdrop, alt: first.title, fit: "cover", focus: "top", positioned: full },
            { type: "Image", url: SHADE_TV, fit: "cover", positioned: full },
          ] : []),
          // Las filas van antes que la cabecera: el primer foco es el primero del arbol. No pueden tocar la franja:
          // Kino se la salta al subir.
          {
            type: "SingleChildScrollView", key: "filas-" + (view?.key || tab), positioned: { left: 0, right: 0, bottom: 0, ...(compact ? { top: 200 } : { height: strip ? 244 : 222 }) },
            gap: 16, padding: { bottom: 24 }, children: below,
          },
          ...(strip ? [{ ...strip, positioned: { left: 0, right: 0, height: 56, ...(compact ? { top: 138 } : { bottom: 248 }) } }] : []),
          ...(first ? [{
            type: "Column", gap: strip ? 4 : 8, mainAxisAlignment: compact ? "start" : "end", positioned: compact ? { top: 68, left: 48, right: 48, height: 68 } : { top: 68, left: 48, width: 540, bottom: strip ? 306 : 234 },
            children: [
              { type: "Text", focusSlot: "title", text: first.title, style: compact ? "h3" : "h2", maxLines: strip ? 1 : 2 },
              { type: "Text", focusSlot: "subtitle", text: first.subtitle, style: "p", maxLines: compact ? 1 : strip ? 3 : 4 },
              ...(compact ? [] : [{ type: "ElevatedButton", key: "ver-ahora", focusSlot: "play", icon: "play", labelText: "Ver ahora", onPressed: openTitle(first) }]),
            ],
          }] : []),
          {
            type: "Row", gap: 16, crossAxisAlignment: "center", positioned: { top: 16, left: 48, right: 72 },
            children: [
              LOGO_IMAGE,
              { type: "SingleChildScrollView", direction: "horizontal", flex: 1, children: [{ type: "Row", gap: 4, children: TABS.map((t) => tabLink(t, tab)) }] },
              { type: "IconButton", icon: "search", labelText: "Buscar en Doramasia", onPressed: { go: { search: { q: "" } } } },
            ],
          },
          { ...LOADING_BAR, positioned: { top: 60, left: 48, right: 48 } },
        ],
      }, ...(view?.popups || [])],
    },
  };
}

// ---------- seguir viendo ----------
// Que titulos se han reproducido lo anota `resolve` en `kino.progress`; por donde va cada uno lo dice el
// historial de Kino, que se guarda tambien al salir sin pausar. Sin ese permiso queda lo que avise `playerEvent`.
const canKeepPlace = () => typeof kino.progress === "object" && kino.progress !== null;
// `kino.progress` solo admite letras, numeros y . _ ~ - en el id.
const placeId = (ref) => ref.replace("/", "~").replace(/[^A-Za-z0-9._~-]/g, "").slice(0, 128);
// "<nombre>-1x11" es el capitulo 11. Ese nombre casi siempre es el de la serie; si no, `rememberSerie` guarda cual es.
const serieOf = (chapterRef) => chapterRef.replace(/-\d+x\d+$/, "");
function serieRef(chapterRef) {
  const name = serieOf(chapterRef);
  return kino.storage.get("serie:" + name) || name.replace(/[^A-Za-z0-9._~-]/g, "");
}
function rememberSerie(name, ref) {
  try {
    if (name !== ref.slice(ref.indexOf("/") + 1)) kino.storage.set("serie:" + name, ref);
  } catch { /* almacen lleno: "Seguir viendo" usa el nombre del capitulo */ }
}
// En el celular `playerEvent` no recibe nuestro ref sino el de Kino: "plg1:doramasia:<JSON en base64>", con el nuestro en `r`.
function ownRef(ref) {
  if (!ref.startsWith("plg1:")) return ref;
  try {
    return JSON.parse(atob(ref.slice(ref.lastIndexOf(":") + 1).replace(/-/g, "+").replace(/_/g, "/"))).r || null;
  } catch { return null; }
}
// Hasta la 1.6.0 ese ref se guardaba tal cual, sin los dos puntos: esas entradas no son de ningun titulo.
const isPlace = (p) => typeof p.resume?.ref === "string" && !p.resume.ref.startsWith("plg1");
const FINISHED = 0.93;

// Ficha de lo reproducido: asi la fila no depende de que Doramasia responda.
const CARD_TTL = 90 * 24 * 60 * 60 * 1000;
function keepCard(ref) {
  const item = looked.get(ref);
  if (!item) return;
  try {
    kino.storage.set("ficha:" + ref, JSON.stringify({ ...item, overview: item.overview && shorten(item.overview, 300) }), { ttlMs: CARD_TTL });
  } catch { /* almacen lleno: se vuelve a pedir */ }
}
function readCard(ref) {
  try {
    const kept = !looked.get(ref) && kino.storage.get("ficha:" + ref);
    if (kept) looked.set(ref, JSON.parse(kept));
  } catch { /* ficha ilegible: se vuelve a pedir */ }
}

function chapterName(season, number) {
  return season > 1 ? `T${season} · Cap. ${number}` : `Capítulo ${number}`;
}

function placeLabel({ season, episode, minutes }, fraction) {
  const left = minutes && fraction > 0 ? Math.max(1, Math.round((1 - fraction) * minutes)) + " min" : "";
  if (!episode) return left ? "Quedan " + left : "Empezada";
  return chapterName(season, episode) + (left && " · quedan " + left);
}

// `after` es el capitulo que termino: el historial de Kino lo seguira dando hasta que se abra el siguiente.
const setNext = (id, { season, episode, ref, minutes, name, at }, next) => kino.progress.set({
  id, fraction: 0, done: false, label: "Sigue: " + chapterName(next.season, next.number),
  resume: { ref, minutes, name, at, season: next.season, episode: next.number, after: `${season}x${episode}` },
});

// `titleRef` es la serie o la pelicula; una pelicula no lleva `episode`.
async function keepPlace(type, { titleRef, season, episode, positionMs, durationMs, name }) {
  const id = placeId(titleRef);
  keepCard(titleRef);
  const kept = await kino.progress.get(id);
  const minutes = durationMs > 0 ? Math.round(durationMs / 60000) : kept?.resume?.minutes;
  const place = { ref: titleRef, season, episode, minutes, name: name || kept?.resume?.name, at: Date.now() };
  const fraction = durationMs > 0 && positionMs >= 0 ? Math.min(1, positionMs / durationMs) : 0;
  if (type === "ended" || fraction >= FINISHED) {
    const next = episode && (await episodes(titleRef)).episodes.find((e) => e.season > season || (e.season === season && e.number > episode));
    // Una pelicula acaba aqui; de una serie falta saber si aun salen capitulos: lo mira `reviewFinished`.
    if (!next) {
      if (!titleRef.startsWith("peliculas/")) reviewedAt = 0;
      return kino.progress.set({ id, fraction: 1, done: true, resume: { ...place, closed: titleRef.startsWith("peliculas/") || undefined } });
    }
    return setNext(id, place, next);
  }
  // Al empezar aun no se ha saltado al punto guardado: no se pisa el avance del mismo capitulo.
  const same = type === "started" && kept && !kept.done && kept.fraction > 0 && kept.resume?.season === season && kept.resume?.episode === episode;
  const seen = same ? kept.fraction : fraction;
  return kino.progress.set({ id, fraction: seen, done: false, label: placeLabel(place, seen), resume: place });
}

// Nunca impide reproducir: si falla, solo queda en el registro.
async function tryKeepPlace(type, ref, more) {
  if (!canKeepPlace()) return;
  try {
    const chapter = ref.match(/-(\d+)x(\d+)$/);
    const movie = ref.startsWith("peliculas/");
    await keepPlace(type, { titleRef: movie ? ref : serieRef(ref), ...(!movie && chapter ? { season: Number(chapter[1]), episode: Number(chapter[2]) } : {}), ...more });
    log("seguir viendo:", type, ref);
  } catch (e) {
    log("seguir viendo:", type, ref, e.code || "", e.message);
  }
}

export async function playerEvent(event, context) {
  if (!["started", "paused", "ended"].includes(event?.type) || !context?.ref) return null;
  if (context.kind !== "movie" && context.kind !== "episode") return null;
  const { title, positionMs, durationMs } = context;
  const ref = ownRef(context.ref);
  if (!ref) return null;
  await tryKeepPlace(event.type, ref, { positionMs, durationMs, name: text(title) });
  return null;
}

// El historial admite 30 consultas por minuto y la pantalla se dibuja varias veces seguidas.
let history = { at: 0, list: [] };
async function kinoHistory() {
  if (typeof kino.library !== "object" || kino.library === null) return [];
  if (Date.now() - history.at < 3000) return history.list;
  try {
    history = { at: Date.now(), list: await kino.library.watched({ limit: 100 }) };
  } catch (e) {
    // Sin el permiso queda vacio; si solo se pidio demasiado seguido, vale lo ultimo.
    history = { at: Date.now(), list: e.code === "rate_limited" ? history.list : [] };
    log("historial de Kino:", e.code || "", e.message);
  }
  return history.list;
}

const plainName = (name) => String(name || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const DAY = 24 * 60 * 60 * 1000;

// El historial no dice de que plugin es cada titulo ni su ref: se empareja por el nombre.
function matchHistory(places, list) {
  const matches = new Map();
  const used = new Set();
  for (const p of places) {
    const item = looked.get(p.resume.ref);
    const kind = p.resume.ref.startsWith("peliculas/") ? "movie" : "series";
    const names = [kino.storage.get("historial:" + p.id), p.resume.name, item?.title, item?.originalTitle].map(plainName).filter(Boolean);
    const entry = list.find((e) => e.kind === kind && !used.has(e) && names.includes(plainName(e.title)) && !(kind === "movie" && e.year && item?.year && Math.abs(e.year - item.year) > 1));
    if (entry) {
      used.add(entry);
      matches.set(p.id, entry);
    }
  }
  // Kino puede mostrar otro nombre. Lo ultimo que se reprodujo en Kino es lo ultimo que se anoto aqui
  // si coinciden el dia y el capitulo: entonces se recuerda ese nombre.
  const [last] = places;
  const [entry] = list;
  if (last && entry && !matches.has(last.id) && !used.has(entry) && last.resume.episode && entry.kind === "series"
    && entry.season === last.resume.season && entry.episode === last.resume.episode
    && entry.watchedAtMs === Math.floor(last.resume.at / DAY) * DAY) {
    matches.set(last.id, entry);
    try {
      kino.storage.set("historial:" + last.id, entry.title);
    } catch { /* almacen lleno: se vuelve a emparejar la proxima vez */ }
  }
  return matches;
}

// Pone en un titulo anotado el capitulo y el avance que tiene Kino.
async function withHistory(p, entry) {
  if (!entry || !(entry.progress >= 0)) return p;
  const { resume } = p;
  const season = resume.episode ? entry.season ?? resume.season : undefined;
  const episode = resume.episode ? entry.episode ?? resume.episode : undefined;
  if (entry.progress >= FINISHED) {
    if (resume.after === `${season}x${episode}`) return p;
    await keepPlace("ended", { titleRef: resume.ref, season, episode });
    return await kino.progress.get(p.id) || p;
  }
  return { ...p, fraction: entry.progress, label: placeLabel({ season, episode, minutes: resume.minutes }, entry.progress) };
}

// Filas "Seguir viendo" y "Finalizados"; la segunda, solo con el nombre: Inicio roza los 600 nodos que admite Kino.
// `hold` es lo que necesita el menu de la pulsacion larga.
const NO_SHELVES = { going: [], finished: [] };
async function shelves() {
  if (!canKeepPlace()) return NO_SHELVES;
  try {
    const all = (await kino.progress.list({ limit: 100 })).filter(isPlace);
    const places = all.filter((p) => !p.done).slice(0, ROW_CARDS);
    unsure = all.filter((p) => p.done && !isClosed(p));
    const closed = all.filter((p) => p.done && isClosed(p)).sort((a, b) => (b.resume.at || 0) - (a.resume.at || 0)).slice(0, ROW_CARDS);
    const refs = [...places, ...closed].map((p) => p.resume.ref);
    if (!refs.length) return NO_SHELVES;
    for (const ref of refs) readCard(ref);
    const [list] = await Promise.all([places.length ? kinoHistory() : [], lookUp(refs)]);
    const matches = matchHistory(places, list);
    const current = await Promise.all(places.map((p) => withHistory(p, matches.get(p.id)).catch(() => p)));
    // Lo que el historial acaba de dar por terminado.
    const ended = current.filter((p) => p.done);
    unsure.push(...ended.filter((p) => !isClosed(p)));
    const cards = (row, list, more) => withItems([{
      ...row, items: list.map((p) => {
        const item = looked.get(p.resume.ref);
        if (item && (item.backdrop || item.poster)) return { ...item, ...more(p), hold: { id: p.id, row: row.id } };
        log(row.id + ": sin ficha", p.resume.ref);
        return null;
      }).filter(Boolean),
    }]);
    const going = cards({ id: "seguir", title: "Seguir viendo" }, current.filter((p) => !p.done), (p) => ({ note: p.label, fraction: p.fraction }));
    const finished = cards({ id: "finalizados", title: "Finalizados" }, [...ended.filter(isClosed), ...closed].slice(0, ROW_CARDS), () => ({ note: "" }));
    log(`seguir viendo: ${places.length} titulos, ${matches.size} con historial de Kino (${list.length} vistos); ${closed.length} finalizados`);
    return { going, finished };
  } catch (e) {
    log("seguir viendo:", e.code || "", e.message);
    return NO_SHELVES;
  }
}

// Una serie vista hasta lo ultimo que hay puede seguir en emision: hasta saberlo no sale en "Finalizados". Se mira con
// la pantalla ya abierta, para no retrasarla, y se repite por si han subido otro capitulo.
const isClosed = (p) => p.resume.closed === true || p.resume.ref.startsWith("peliculas/");
let unsure = [];
let reviewedAt = 0;
const reviewDue = () => unsure.length > 0 && Date.now() - reviewedAt > PAGE_TTL;
async function reviewFinished() {
  // Las que mas tiempo llevan sin mirarse, primero: `set` las pone al principio de la lista. De cinco en cinco, porque
  // cada una puede pedir sus capitulos.
  const group = unsure.splice(-5);
  if (!unsure.length) reviewedAt = Date.now();
  const found = await api("query {" + group.map(({ resume: { ref } }, i) =>
    ` t${i}: detailDorama(filter: { slug: ${JSON.stringify(ref.slice(ref.indexOf("/") + 1))} }) { ${AIRING_FIELDS} }`).join("") + " }", undefined, CARDS_WAIT).catch((e) => {
    // No se insiste hasta pasado un rato.
    reviewedAt = Date.now();
    throw e;
  });
  for (const [i, p] of group.entries()) {
    const serie = found["t" + i];
    const { ref, season, episode, online } = p.resume;
    try {
      // Una ya revisada solo cambia si cambia el total de capitulos subidos.
      if (serie && episode && serie.number_of_episodes_online !== online) {
        const next = (await episodes(ref)).episodes.find((e) => e.season > season || (e.season === season && e.number > episode));
        if (next) {
          await setNext(p.id, p.resume, next);
          continue;
        }
      }
      const closed = !serie || !stillAiring(serie, new Date()) || undefined;
      await kino.progress.set({ id: p.id, fraction: 1, done: true, resume: { ...p.resume, online: serie?.number_of_episodes_online, closed } });
    } catch (e) {
      log("finalizados:", ref, e.code || "", e.message);
    }
  }
}

// Menu de la pulsacion larga en una tarjeta de esas dos filas.
function holdMenu({ id, row, title }) {
  const arg = JSON.stringify({ id, row });
  const remove = (label) => ({ label, icon: "delete", onTap: "olvidar", arg });
  return {
    menu: {
      title: shorten(title, 80),
      items: row === "finalizados" ? [remove("Quitar de Finalizados")]
        : [remove("Quitar de Seguir viendo"), { label: "Marcar como finalizado", icon: "check", onTap: "finalizar", arg }],
    },
  };
}

async function changeShelf(name, { id, row: rowId }, { tv, unlocked }) {
  try {
    const p = await kino.progress.get(id);
    if (p && name === "olvidar") await kino.progress.clear(id);
    else if (p) await kino.progress.set({ id, fraction: 1, done: true, resume: { ...p.resume, at: Date.now(), closed: true } });
    // La tarjeta ya no esta: en la TV el foco pasa a la primera de su fila o, si era la unica, a la primera de todas.
    const rows = tv ? await fullRows("inicio", unlocked) : [];
    const row = rows.find((r) => r.id === rowId) || rows[0];
    return { state: { shown: Date.now(), opened: null }, ...(row ? { focus: cardKey("inicio", row, row.items[0]) } : {}), toast: name === "olvidar" ? "Quitado de la lista" : "Está en Finalizados, al final de Inicio" };
  } catch (e) {
    log(name, id, e.code || "", e.message);
    return { toast: "No se pudo cambiar. Inténtalo otra vez." };
  }
}

// ---------- avisos de capitulos nuevos ----------
// Kino la ejecuta en segundo plano cada pocas horas, con 20 s y 10 peticiones de tope: aqui caben cinco.
const NEWS_KEY = "avisos";
const NEWS_WAIT = 3500;
const MAX_FOLLOWED = 30;

// Kino 1.3 ya avisa en el celular de lo que se ve o se guarda en favoritos; en la TV no.
function kinoTellsNews() {
  const [major, minor] = String(kino.appVersion).split(".").map(Number);
  return kino.device !== "tv" && (major > 1 || (major === 1 && minor >= 3));
}

function readNews() {
  try {
    return JSON.parse(kino.storage.get(NEWS_KEY)) || {};
  } catch { return {}; /* copia ilegible: se empieza a contar de nuevo */ }
}

const namesOf = (d) => [plainName(d.name_es), plainName(d.name)];

// Un favorito solo trae su nombre: se busca entre las series en emision, las unicas que reciben capitulos.
// Una que ya se seguia puede haber salido de emision justo con su ultimo capitulo: esa sale de `before`.
async function savedSeries(before) {
  let saved;
  try {
    saved = await kino.library.saved({ kind: "series", limit: 100 });
  } catch (e) {
    log("avisos: sin favoritos:", e.code || "", e.message);
    return [];
  }
  const names = new Set(saved.map((s) => plainName(s.title)));
  const saves = (list) => list.some((name) => name && names.has(name));
  const refs = Object.keys(before).filter((ref) => saves(before[ref].names));
  for (let page = 1; names.size && page <= 2; page++) {
    const { list } = await api(`query($page: Int) { list: paginationDorama(page: $page, limit: 100, sort: _ID_DESC, filter: { emision: true, commingSoon: false }) { pageInfo { hasNextPage } items { __typename slug name name_es isTVShow } } }`, { page }, NEWS_WAIT);
    for (const d of list.items) {
      if (saves(namesOf(d))) refs.push(itemOf(d)?.ref);
    }
    if (!list.pageInfo.hasNextPage) break;
  }
  return refs.filter(Boolean);
}

export async function job({ id }) {
  try {
    if (id === "hoy") await remindToday();
    else if (id === "capitulos" && !kinoTellsNews()) await lookForNews();
  } catch (e) {
    // Tres fallos seguidos harian que Kino pausara la tarea: con Doramasia caida se espera a la proxima vuelta.
    log("avisos:", e.code || "", e.message);
  }
}

async function lookForNews() {
  const before = readNews();
  const places = new Map((await kino.progress.list({ limit: 100 }))
    .filter((p) => p.resume?.episode && typeof p.resume.ref === "string").map((p) => [p.resume.ref, p.resume]));
  const refs = [...new Set([...await savedSeries(before), ...places.keys()])].slice(0, MAX_FOLLOWED);
  const seen = {};
  for (let i = 0; i < refs.length; i += 10) {
    const group = refs.slice(i, i + 10);
    const found = await api("query {" + group.map((ref, n) =>
      ` t${n}: detailDorama(filter: { slug: ${JSON.stringify(ref.slice(ref.indexOf("/") + 1))} }) { ${DORAMA_FIELDS} }`).join("") + " }", undefined, NEWS_WAIT);
    for (const [n, ref] of group.entries()) {
      const serie = found["t" + n];
      const online = serie?.number_of_episodes_online || 0;
      const known = before[ref]?.online;
      // El conteo baja cuando se borra un video: se guarda el mayor para no avisar dos veces del mismo capitulo.
      seen[ref] = { online: Math.max(known ?? 0, online), names: serie ? namesOf(serie) : before[ref]?.names || [] };
      // La campanita se ve sin el codigo +18.
      if (known === undefined || online <= known || isAdult(itemOf(serie))) continue;
      const place = places.get(ref);
      if ((serie.seasons || []).length <= 1 && place?.episode >= online) continue;
      const { title, id: slug } = itemOf(serie);
      const added = online - known;
      try {
        await kino.notifications.post({
          id: "cap." + slug.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 60),
          title: title.slice(0, 80),
          text: `${added === 1 ? "1 capítulo nuevo" : added + " capítulos nuevos"}. Ya hay ${online} para ver.`,
          go: { screen: { args: { serie: { ref, id: slug, title: title.slice(0, 200) } } } },
        });
      } catch (e) {
        // Sin avisar no se da por visto: se intenta en la proxima vuelta.
        seen[ref].online = known;
        log("avisos:", ref, e.code || "", e.message);
      }
    }
  }
  kino.storage.set(NEWS_KEY, JSON.stringify(seen));
  log(`avisos: ${refs.length} series revisadas`);
}

// ---------- aviso de lo que toca hoy ----------
// Un solo aviso al dia con todas las series que se siguen. Kino avisa de un capitulo cuando ya se puede ver, pero
// no de que dia toca: este sale tambien en el celular. Las diarias no entran: seria el mismo aviso cada dia.
const TODAY_KEY = "aviso-hoy";
const MAX_DUE = 20;

async function followedNow() {
  const saved = await kino.library.saved({ kind: "series", limit: 100 }).catch((e) => {
    log("aviso de hoy: sin favoritos:", e.code || "", e.message);
    return [];
  });
  const names = new Set(saved.map((s) => plainName(s.title)).filter(Boolean));
  const refs = new Set((await kino.progress.list({ limit: 100 })).filter((p) => p.resume?.episode).map((p) => p.resume.ref));
  return ({ ref, id, title, originalTitle }) => refs.has(ref) || refs.has(id) || [title, originalTitle].some((name) => names.has(plainName(name)));
}

// Capitulos de la temporada en emision que aun no tienen video.
// Los que el sitio no conto (ver `withVideo`) cuentan como subidos si el total de la serie los incluye, por orden.
function pendingOf({ online, season }, own, all = own) {
  const pending = (own?.items || []).filter((e) => !e.count_links);
  // Con mas de una pagina no estan todos y no se puede echar la cuenta.
  if (!all || all.pageInfo.hasNextPage) return pending;
  const before = all.items.filter((e) => e.count_links || (e.count_links == null && e.season_number < season)).length;
  let uploaded = (online || 0) - before;
  return pending.filter((e) => e.count_links != null || uploaded-- <= 0);
}

// El dia de la semana se queda puesto aunque la serie pare. Si sus capitulos pendientes llevan fecha, el
// siguiente tiene que tocar ya (el sitio va a veces un dia por detras de Asia) o llevar menos de dos semanas de retraso.
async function reallyDue(plans, now) {
  if (!plans.length) return [];
  const chapters = (key, filter) => ` ${key}: paginationEpisode(page: 1, limit: 100, sort: NUMBER_ASC, filter: { ${filter} }) { pageInfo { hasNextPage } items { season_number episode_number air_date count_links } }`;
  const found = await api("query {" + plans.map((p, i) => {
    const serie = `serie_id: ${JSON.stringify(p.serieId)}`;
    // El total es de toda la serie: con varias temporadas hacen falta tambien las otras.
    return chapters("t" + i, `${serie}, season_number: ${Number(p.season)}`) + (p.several ? chapters("a" + i, serie) : "");
  }).join("") + " }", undefined, NEWS_WAIT);
  const [from, to] = [dateKey(addDays(now, -14)), dateKey(addDays(now, 1))];
  return plans.filter((p, i) => {
    const dates = pendingOf(p, found["t" + i], p.several ? found["a" + i] || null : undefined).map((e) => episodeOf(e).airDate).filter(Boolean).sort();
    return !dates.length || (dates[0] >= from && dates[0] <= to);
  });
}

async function remindToday() {
  const now = new Date();
  const today = dateKey(now);
  const told = kino.storage.get(TODAY_KEY);
  if (told === today) return;
  // El aviso de ayer ya no es cierto.
  if (told) {
    await kino.notifications.clear("hoy");
    kino.storage.set(TODAY_KEY, "");
  }
  const follows = await followedNow();
  const plans = (await airingSeries(NEWS_WAIT)).map((d) => planOf(d, now))
    .filter((p) => p && !p.daily && p.days.includes(now.getDay()) && (!p.premiere || p.premiere <= today) && !isAdult(p.item) && follows(p.item));
  const due = (await reallyDue(plans.slice(0, MAX_DUE), now)).map((p) => p.item.title);
  log(`aviso de hoy: ${due.length} de ${plans.length} series`);
  if (!due.length) return;
  const day = `${WEEK[now.getDay()].toLowerCase()} ${now.getDate()}`;
  await kino.notifications.post({
    id: "hoy",
    title: shorten(due.length === 1 ? `Hoy toca capítulo de ${due[0]}` : `Hoy tocan capítulos de ${due.length} de tus series`, 79),
    text: shorten(due.length === 1 ? `Previsto para el ${day}. Puede tardar unas horas en subirse.` : `Previstos para el ${day}: ${due.join(", ")}`, 159),
    go: { screen: { args: { calendario: true } } },
  });
  kino.storage.set(TODAY_KEY, today);
}

// Kino no deja abrir una ficha desde un aviso, solo esta pantalla: aqui se ofrece ir a ella.
function newsDialog(route) {
  const serie = route?.args?.serie;
  if (typeof serie?.ref !== "string" || typeof serie.title !== "string") return {};
  return {
    dialog: {
      title: serie.title, body: "Hay capítulos nuevos para ver.",
      buttons: [{ label: "Ver capítulos", variant: "primary", event: "serie", arg: JSON.stringify(serie) }, { label: "Ahora no", variant: "text" }],
    },
  };
}

// Kino no esconde los +18 en una pantalla propia: se quitan aqui mientras su codigo este bloqueado.
const allowed = (items, unlocked) => (unlocked === true ? items : items.filter((i) => !isAdult(i)));
const allowedRows = (rows, unlocked) => withItems(topTen(rows.map((row) => ({ ...row, items: allowed(row.items, unlocked) }))));

const fullRows = async (tab, unlocked) => {
  const [{ going, finished }, rows] = await Promise.all([tab === "inicio" ? shelves() : NO_SHELVES, fullPage(tab)]);
  return allowedRows([...going, ...rows, ...finished], unlocked);
};
const followsFocus = (device, caps) => device === "tv" && Boolean(caps?.includes("immersive") && caps.includes("focusDetails"));
// Una TV sin detalle de foco conserva las filas de Kino.
const hasCards = (device, caps) => Boolean(caps?.includes("immersive")) && (device !== "tv" || followsFocus(device, caps));

function noticeText(e) {
  const notice = toNotice(e);
  log("pantalla:", notice.code, notice.message);
  return notice.userMessage || NOTICES.rejected[1];
}

// La vista de una pestaña con tarjetas propias.
async function cardView(tab, state, { tv, unlocked }) {
  const filter = filterOf(tab, state);
  if (filter?.picks.length || (filter && state.panel)) return filterView(tab, filter, state, { tv, unlocked });
  const page = readyPage(tab)?.page || await loadPage(tab);
  const rows = await fullRows(tab, unlocked);
  if (tab === "calendario") return calendarView(rows, page.plans, dayOf(state), tv);
  // En el celular los destacados ya pasan solos arriba: no se repiten en una fila.
  const stars = allowed(page.stars, unlocked);
  const nodes = rows.filter((row) => tv || row.id !== "destacados" || !stars.length).map((row) => cardRow(tab, row, tv));
  return {
    cards: true, stars, nodes, first: rows[0]?.items[0], picker: [],
    ...(filter ? filterBar(tab, filter, { tv, lead: rows[0]?.items[0] }) : {}),
  };
}

// Kino ignora el `focus` de la respuesta al volver de una ficha, pero respeta `autofocus`: se deja en la tarjeta abierta
// y, tras "Ver más", en la primera nueva.
function landOn(view, key) {
  if (!key) return view;
  const nodes = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    nodes.push(node);
    Object.values(node).forEach(walk);
  };
  walk(view);
  const card = nodes.find((node) => node.key === key && node.onTap);
  if (!card) return view;
  for (const node of nodes) delete node.autofocus;
  card.autofocus = true;
  return view;
}

export async function screen({ state, caps, device, insets, adultsUnlocked }) {
  const tab = tabOf(state.tab);
  // Kino pudo cerrar el motor con la pantalla abierta: entonces se carga otra vez.
  let { failed } = state;
  let page = null;
  const tv = followsFocus(device, caps);
  const cards = hasCards(device, caps);
  if (state.tab && !failed) {
    try {
      if (cards) page = await cardView(tab, state, { tv, unlocked: adultsUnlocked });
      else {
        const { stars, rows: all } = readyPage(tab)?.page || await loadPage(tab);
        const day = dayOf(state);
        const rows = dayRows(tab, allowedRows(all, adultsUnlocked), day);
        const picker = tab === "calendario" ? dayPicker(day, rows) : [];
        page = { stars: allowed(stars, adultsUnlocked), rows, picker, nodes: railsOf(tab, rows) };
      }
    } catch (e) {
      failed = noticeText(e);
    }
  }
  if (page?.panel) return page.panel;
  if (tv) return landOn(tvScreen(tab, page, failed, caps), state.opened);
  if (caps?.includes("immersive")) return immersiveScreen(tab, page, failed, { device, insets, caps });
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

export async function screenEvent(event) {
  if (event.name === "serie") return openTitle({ ...JSON.parse(event.arg), kind: "series" });
  // El aviso de "hoy toca" abre el calendario.
  if (event.name === "open" && event.route?.args?.calendario === true) event = { ...event, state: { ...event.state, tab: "calendario" } };
  const answer = await answerEvent(event);
  // Kino recuerda lo que enseño la pulsacion: la barra de carga hay que quitarla, tambien si fallo.
  if (event.name === "tab") return { ...answer, ui: [{ hide: "cargando" }] };
  return event.name === "open" ? { ...answer, ...newsDialog(event.route) } : answer;
}

// Kino manda un `show` nada mas abrir: dibujar otra vez lo mismo solo retrasaria la primera pulsacion.
const JUST_OPENED = 3000;
let openedAt = 0;

async function answerEvent({ name, arg, value, state, device, caps, adultsUnlocked }) {
  if (name === "open") openedAt = Date.now();
  if (name !== "adelantar" && name !== "show") pressedAt = Date.now();
  if (name === "soon") {
    try {
      return await soonAnswer(tabOf(state.tab), arg);
    } catch (e) {
      return { toast: noticeText(e) };
    }
  }
  // De vuelta del reproductor: se dibuja otra vez para poner al dia "Seguir viendo".
  if (name === "show") {
    if (Date.now() - openedAt < JUST_OPENED) return null;
    history.at = 0;
    // Las demas pestañas no cambian al volver.
    return ["inicio", "calendario"].includes(tabOf(state.tab)) ? { state: { shown: Date.now() } } : null;
  }
  if (name === "adelantar") return loadAhead(tabOf(state.tab));
  if (name === "abrir") {
    const { key, go } = JSON.parse(arg);
    return { state: { opened: key }, go };
  }
  if (name === "mantener") return holdMenu(JSON.parse(arg));
  if (name === "olvidar" || name === "finalizar") return changeShelf(name, JSON.parse(arg), { tv: followsFocus(device, caps), unlocked: adultsUnlocked });
  if (name === "dia") return { state: { day: Number(arg) } };
  if (name === "ajuste") return tuneCalendar(arg, value, state);
  if (FILTER_EVENTS.includes(name) || (name === "retry" && state.filter)) {
    const answer = await filterAnswer({ name, arg, state, tv: followsFocus(device, caps), unlocked: adultsUnlocked });
    return answer?.state ? { ...answer, state: { opened: null, ...answer.state } } : answer;
  }
  if (!["open", "tab", "retry"].includes(name)) return null;
  const tab = tabOf(name === "tab" ? value || arg : state.tab);
  try {
    // Una pestaña vieja se enseña ya; el temporizador la pone al dia.
    if (!readyPage(tab)) await loadPage(tab);
    const answer = { state: { tab, failed: null, day: null, filter: null, panel: null, missed: null, decade: null, opened: null } };
    if (!hasCards(device, caps)) return answer;
    const rows = await fullRows(tab, adultsUnlocked);
    if (device !== "tv") return answer;
    if (tab === "calendario") return name === "tab" ? answer : { ...answer, focus: "dia-" + dayOf({}) };
    const [row] = rows;
    // Al cambiar de pestaña el foco se queda en ella; al abrir va a la primera tarjeta.
    return name === "tab" || !row ? answer : { ...answer, focus: cardKey(tab, row, row.items[0]) };
  } catch (e) {
    return { state: { tab, failed: noticeText(e), filter: null, panel: null } };
  }
}

// Logo oficial de doramasia.com, reducido a 160 px de alto.
const LOGO = "data:image/png;base64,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";
const LOGO_IMAGE = {
  type: "Image", url: LOGO, alt: "Doramasia", aspect: "2.41:1", fit: "contain", height: 40,
  fallback: { type: "Text", text: "Doramasia", style: "h3" },
};
// Degradados: negro hacia abajo para leer la cabecera, y hacia el fondo de Kino (#0E0E0E) al pie de la portada.
const SHADE_TOP = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAABQAAAABACAYAAABFhNo8AAAB5klEQVR42u3bSQ2AABAEwSbg3wzyOD3wIBxVEvbZmR2qOQAAAADgk6ZqcQYAAAAA6LMBcHUGAAAAAEgABAAAAAASAAEAAACABEAAAAAAIAEQAAAAAEgABAAAAAASAAEAAAAgARAAAAAASAAEAAAAABIAAQAAAIAEQAAAAAAgARAAAAAASAAEAAAAgH4dADdnAAAAAIAsAAEAAACABEAAAAAAIC/AAAAAAEAWgAAAAABAFoAAAAAAQBaAAAAAAJAFIAAAAACQBSAAAAAAkAUgAAAAAJAACAAAAADkBRgAAAAAyAIQAAAAABIAAQAAAIAEQAAAAAAgARAAAAAASAAEAAAAABIAAQAAAIAEQAAAAAAgARAAAAAAEgABAAAAgARAAAAAACABEAAAAADo5gC4OwMAAAAAZAEIAAAAACQAAgAAAAB5AQYAAAAAsgAEAAAAALIABAAAAAASAAEAAAAgL8AAAAAAQBaAAAAAAEACIAAAAACQAAgAAAAAJAACAAAAAAmAAAAAAJAACAAAAAAkAAIAAAAACYAAAAAAQI8IgIczAAAAAEAWgAAAAABAFoAAAAAAQBaAAAAAAEAWgAAAAADANWM1OAMAAAAAJAACAAAAAL0uAAIAAAAAAAAAAAAAAAAAAI9xAj89OvlQ8mu3AAAAAElFTkSuQmCC";
const SHADE_BOTTOM = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAABACAYAAABsv8+/AAABCklEQVR42u3ZwQ0AIAgEwdPgl/7LtQ0jMyXw2hyruwMAzFJJjjMAwLwAKGcAAAsAACAAAAAvAADAAgAACAAAwAsAALAAAAACAADwAgAALAAAgAAAALwAAAALAABgAQAALAAAgAAAAAHgBQAAFgAAQAAAAF4AAIAFAAAQAACAFwAAYAEAAAQAAOAFAABYAAAAAQAAeAEAABYAAEAAAABeAACABQAAEAAA4AUAAFgAAAABAAB4AQAAFgAAwAIAAFgAAAABAAB4AQAAFgAAQAAAAF4AAIAFAAAQAACAFwAAYAEAAAQAAHgBAAACAAD41nYCABAAAIAAAAAEAAAgAAAAAQAACAAAQAAAAM+45n4CF/hGb9gAAAAASUVORK5CYII=";
// Velo de la portada de TV: oscurece la izquierda, el pie y la cabecera sobre la imagen completa.
const SHADE_TV = "data:image/png;base64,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";
// Puestos del Top 10, del 1 al 10.
const TOP_NUMBERS = [
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHwAAAC4CAMAAAAWuXguAAAAw1BMVEUAAAC/v7+vr7+0tL+3t7+ysr+0tLmxsbqzs7u0tLuysryzs7y0tLyysryzs7yysr2zs721tby0tL20tL21tb20tL20tL2zs720tL20tL2zs720tLy0tLyzs7y0tLyzs7xjY2scHCKmpq5aWmF2dn5oaHB8fIOXl6C0tL2ioqltbXScnKQqKjFHR005OT9xcXlVVVyvr7g0NDuOjpeTk5tLS1IhISclJSyrq7NQUFc9PUSFhY1CQkgvLzaJiZJfX2aAgIjZEHC6AAAAQXRSTlMACBAYICgwOEBIUFhgaHB4gIePl5+nr7e/x8/X3+fv9////////////////////////////////////////////8IafYIAAAKgSURBVHja7dxnc9pAEAZg0UQxNkkMLhTjxTEcRDQbS7hQ/v+v8kgnJAeDYJLcrjPz7uedfeaF06mgwbJQKBQK9TXKPr/aV9VTw3axrRKqahavJ9mqbdQuqeQyil8K4nYgrN52lXG85gM92lmm8Uyw1Fcy+A9/fscVwXXwexLBL/zxU0cE18f4mCTwdCvpGzeMnwfTn0gCzwfD1ySBpxv+7LkjgutN/Y4kcP2FP5IEfhZMnj5I4OFZ/JkEcFtfOt2SAJ4Ndhf1kwRwW9tLEsCLN8HUnieAl/Va6y+IH/+m7fmI+PGqtn8dzv3P8XR4oTzziB0v6GWu1i5x46nv4X3AmIgbz12H9h2x4+WbcJk/ETeeroWxZw5x45vYey/RzeG5q5DuvxAznqpsHj10PWLG842Qnk+IeHH7YnOT/+oQL56N6M6QiBXPVqNnGwOXWPFiLaJnD0SMeKbSjOj+hIgRL8ShVWdFxImffKRd4sU3Zy81v/eImPGQXk5cIhl8sKC/rj/Gj5o+WY49Idxd+3uADO70gkZHAh919LpcCODPUyWG30b7EDseLDUh3JkpMfylr9laix13B2HkitXkxofhEdYuWdy41w1jN22LG9/EVpcZixmPYt+UdSMjvhWbE3973IrNh0d0HJsLH72qz7F58Jj+LTYHvuhGdL201WgYH8anr+bJp0aT+GLQj+nyjkZjuDtZxqfN1u73Lozh8w/0WcrixeMPfB9tHq8VExpN4NF7L41KJrHRBK6furWr+UONJnD/d6v6afpwowncShVyR/UZwY8t4MCBAwcOHDhw4MCBAwcOHDhw4MCBAwcOHDhw4MCBAwcOHDhw4MCBAwcOHDhw4MCBf3lcCf0tnyjekMSrR9hNU3jm+qDdKlr/S70DDac6NvVWkF8AAAAASUVORK5CYII=",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHwAAAC4CAMAAAAWuXguAAAAw1BMVEUAAAC/v7+vr7+0tL+3t7+ysr+0tLmxsbqzs7u0tLuysryzs7y0tLyysryzs7yysr2zs721tby0tL20tL21tb20tL20tL2zs720tL20tL2zs720tLy0tLyzs7y0tLyzs7xjY2scHCKmpq5aWmF2dn58fINoaHCXl6C0tL1tbXScnKRHR00qKjE5OT9xcXlVVVyvr7g0NDuAgIiOjpeTk5tLS1IhISclJSyrq7NQUFc9PUSFhY1CQkgvLzaJiZJfX2aioqmS4mi+AAAAQXRSTlMACBAYICgwOEBIUFhgaHB4gIePl5+nr7e/x8/X3+fv9////////////////////////////////////////////8IafYIAAAcZSURBVHja7Zx7W+o8DMC5iUM5MOSOyBhyYCKXwWByVb7/p3q1LShsNClrt/M+j/nTh+23tEmbpKmx2K/8yq/8yq/8S5LSNC2rHySjJcKAxjW92rL85LFWuL9RB77JFhsWILXCrQLyfaVl4aRVzialznDhyRKSckaa0lXPy23HcTa9oziOff6LZj4hX+nOpr01/WS66DnLk+HX48HQieLP183Hq53Jlenz5scYPOWCsDM/tJ4tTJy8jjvf/ne17Se/53rfHpoCsno/Plm4buyzR9+avZqishsHUf6mzh5eiin9jZ8d8HlRds5gT26uQ3/JaM7eURIb+tLBsV7NINJmpl8T8PnEwdK6b2YwmTLlG2h6gm0fg7UZXMZi9AN77Joy5NkWoMfpmNvPpiTZLvF0amvLrSlNRpRegdl5yp6apnS6DrE1OuZr01RAvwOMrUl+9WpKli2xutYNYsKfTenyQV5c57HvyE/eTQWyIa/+w/Eysn13hirg7oAM/OXQMke+bmUqkTXf36jiG4EXDsUX2vQFuE68bITynfa7w4KludNdoT7C7XBUT5ItfAy/ZTFbngfKgzHimxcc1cmM26ASi75/nrCBF6b+ZdWbGMXX/ctpyvsQpXrqko9Diq9OM5P6af7WWWNU91viqwhTP4akRiWnHVKaTKF+zKKAtXFCwlmfaJU8zd1I3Q1jNM53iIR+yC7aXPgbGbhbfz8bcB/9ewFN1ogcm4FXeJF98DxdB797Qt9evBAHp2j0teRmcyvy9R4nJ0/yQoipDWwN8TL5QZ8X+rnkJecBVZZkZKClWlneplghP/ngvcXxCyrIc13QR0uIUKTDU73nN+kGZCxE8Ucg70mDqm99Jp08ZXM+eYQJwtgA8lR3ya5++tCfr785kI80wNg3Da4WZGtLemO3HiffxSnOVOe8yJx7lxniowvAx58QmW4WGsKZx2cSRLE3YHHTEflOCjKeF8+bbsnqwPne/dcPNEyq1wQmve2BE3v7C0y5EUeXFSbABJ44egEwE/JEDZVg65hXlTw2ygmZu9gpZ4P4wqnSeeDE2DlhCCmr4Wq5WWAGtx4424v3jtPrTbZecxlcir0upLnvAponPbHg2WeQjTCGhzsCc57kVM7JZ5AlBgcncegMgJ+YTxFRv6/H8HPeFfHzmFas1Qw+vBKT4mq9SwXRpKbl9Uuf8YCDF4FFhizU9/xqt/cz0jh4Ddii5v7BM/czKsgTm7gBbFFLvwhSkmjAFvXmE8lIEx0w9jUuIrpOGoC9fQg4jqjQGG4HxII5NfASFEUtBRxH9DzKABxtpNDe8lDYrnDKqeJtKFXLqZtxXmVlaOEDg6tMnVdSehbYHq/xcW7l1rnqjA8dOnLL5epG/caAMg9azFIx6nFakhmBxVcVtk5LIl3wtKEVl88u0Pov9xxwLxAQiRsb/0BsocjcMogCoNtXs7TeGnANjJ0vZaSvbC0LrpZTU68pYs+CnLAEZDv8A++hrWLGGbsP9BiQJNu4iYQ9sRT4OGPvga6lIQndnpJRsOmgAxmaKjYd9HIk7J2CQcey3bn8Qcey2fIiddAzzMdA9pZ2JcrMijMGyr8/vYys6YbMhtQslu06luyINWsh2bRwKnUzy7Fje5jdtmR7mc5OrF3kcb2hyWMX0eyRDR8Exq5pEsSwaXdDQV5uQONzXlFbvBkMy2YNioi2DrqiW3VpScKhObKHYO8Fmx+xDYqT/wW7KS0/ST3SpgxEs9xUOruJZjM7l87GNGYqY4/+bfZWERsOmT7Pzezo2KsI2ayRp5GMgN22JK9rAuweZVdlswcINmvcqsbD19tl7HIUbHZ1pSQtdkig2W/s8kIxJnkPRTS7D1lfpi6NHa9h11S2ffP6qK+L1xDsEWNLj5ER+zfbxoyM7DqytcCyW5rsOjIiXjuw09Lz73b4W+jngQmtO7xEwU42MbXcb3ZDYg4cr2NquV8psC15Cz0mwYM3ZOhQTUgvPMAL+kT2Fno8MIFvEK0UsFMt3IUSZmtS2czYwAR8rYDNqj3gDaJdRwGbXhnbQ4ZOD8kks5NP8O2C72tQctlsGwWrHi/0oq/cFifqZXMX5WQtuWdF9OaUvUMVkmWfTBZx9/RmloLWB9rt4eBWtpZ+tfj+M4aKyKAHER9rSSPOoQ+9LgHlwf/yUsfF3bMMJiX/m5nwrdDhXgG8Aba5HOgfvQCy8YPfIaP0oDLxgz9iFVcAz+A2FDXwirJ7wDAcbF5UCc/jfFwNvIk8vFABp+Y2jAZeEb0BLREenrn5wMmhcMeMBl7G5eJq4K2QVjc/OEkUlm40cD08W/fC68hjQhXwBNSNrxKeDWkn94UXQ3Q0D7we3vLmhbegy98K4eSymm1GA8+Eam9n8Byu0KkGXrTCl9KJsUcFb0YJr0QA18/+P0SYUgvln3Xy5T/B23rIMZoUHwAAAABJRU5ErkJggg==",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHwAAAC4CAMAAAAWuXguAAAAw1BMVEUAAAC/v7+vr7+0tL+3t7+ysr+0tLmxsbqzs7u0tLuysryzs7y0tLyysryzs7yysr2zs721tby0tL20tL21tb20tL20tL2zs720tL20tL2zs720tLy0tLyzs7y0tLyzs7wcHCJjY2umpq58fIN2dn5aWmFoaHCXl6C0tL1tbXSioqmcnKQqKjFHR005OT9VVVxxcXmvr7g0NDuAgIiOjpeTk5tLS1IhISclJSyrq7NQUFc9PUSFhY1CQkgvLzaJiZJfX2alzkm2AAAAQXRSTlMACBAYICgwOEBIUFhgaHB4gIePl5+nr7e/x8/X3+fv9////////////////////////////////////////////8IafYIAAAmCSURBVHja7Vxrd6o6EPUtVVvfitYHoiK+tbVF6/P//6qrSVChJJNAuHfdtTpfzocj7CaZTGb27BCJ/Nmf/dmfeVhCedi/h5p8KVRV02WqWsyH/Tek3updk25qMRMLBziWq7ZN2Go5+fjpStfktVpW6qBf390A683NDGNw+2fn/t/Wa1QWdKHz/GJ9M74cZ5rT9kejP33+VacgZfbfnlZ6fb4sNKptv8dPf0A7Fxg627q/bTc4aqB9GA/8RioQdPyxob+WlsZnH/37Q8UAS/9iL/Z68KEJ2GmwJg82kz6hoyV7AP2TJmgze/Qdf9su0STPHxaaDzvaa1/2E0mJk+tHzaf1yNxXhRc+TZb7vNV824IMvi6I/oKD6fqiBbHtJ9lzMR/Yu4UW0IYEXWDsCTznk5MW2H7wwlf49xg+RkYSsDVtjtHfeMGrGHuraRLROfOcNzznkrA17RtHmwTXBsd+/qFJszGOtDxOh8+Sb02ibXCCA2Nn0A/HMrG17QS9NAN6OoqqE0squLZATvcOTXxB/qTfbMmz3+IotB1404Yj95YYocyKPfQ88nQ4upyGhxE5MqefS45odMSZDbziK+BF1mXqSpVH8Dodbr/rxiFXX8/Yr7noHoUCCL9APysxwBu3H3wyX7KfUOqUL+BvHqChx4DgxjxHh+snvIb6XMnoe3Zah56kp3SV239vWKs9sJGaxTR5SCk27Bx3zkTvM8/WaAfY49bZLgWdp0SqRsqKD/CA6VDzFzR5jMdX1EokjdPNKWvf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",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHwAAAC4CAMAAAAWuXguAAAAw1BMVEUAAAC/v7+vr7+0tL+3t7+ysr+0tLmxsbqzs7u0tLuysryzs7y0tLyysryzs7yysr2zs721tby0tL20tL21tb20tL20tL2zs720tL20tL2zs720tLy0tLyzs7y0tLyzs7xjY2scHCKmpq5aWmF8fIN2dn5oaHCXl6C0tL2ioqltbXScnKQqKjFHR005OT9VVVxxcXmvr7g0NDuAgIiOjpeTk5tLS1IhISclJSyrq7NQUFc9PUSFhY1CQkgvLzaJiZJfX2a7FI0gAAAAQXRSTlMACBAYICgwOEBIUFhgaHB4gIePl5+nr7e/x8/X3+fv9////////////////////////////////////////////8IafYIAAAPBSURBVHja7dxfN+tAFAXwiRb175ZbrlLVTmkFxS1xE6X4/p/KMhPusprsRDN7HQ9zXqP9yX7p7pmglB8/fvz4+eHTaLVzp7XOtTdDOJtMe7mH8UMmfoDt8Ihob4dy+IoJ/XKWOVMuHnTe33/yqDPnmYvvmGRHWgJfNfZZLIEHRyb0Wy2Bt8yN97UE3jD2vZbAl7om9GcRfNfc+ImWwDeM/aIl8JoJ/WEsgv8xN36jJXD7IX6nJfD68fv7DsYieNvc+D8tgW8Z+1RL4LY5nSciuG1OMy2BN4091BJ42pxiCTw4NDf+qCVw25wutARe0JyoeFpXr7UEXtScmHhhcyLiSwV1lYoXNycevm7sSEvgZZoTDd8r0ZxYuG1OT1oCr5VqTiR839z4VEvgJZsTBa+bD/FBIoKXbU4MvHRzIuBpXY0l8G80J/f4dvnm5BxfLV1X3ePfak6u8d9w0cfFYXOKh9HdmIfjRV8E1zKVcducXrPf/cT8YjR8DTWn54m5ysJrcNEXhVQcNqd+SMXhou92QsVxc7oPqThsTv2QisNF32foHBw3JxN6j4bbRd9V9vuOzMVtFg6b07UJ/TAg4bA5xWcm9BXFwQNYV23oTUXCYXOyoR8oEg4XfWnoyyQcH5F+hs7B4RHpY/gROgVPm1NO6JefoTNw3JwuDPhLkXC46LOhtxUJh80pDb1OwvERqQ19S5FwuOibfQndOQ6bU3z+JXTXOF70Db+G7hqHzcmGvq9IOGxONvTjGgnHR6TD+QetXOKwOc2H7hSHi75kPnSXOD4iPc16us0dDpvTVUboDnHbnP7mhD54v9itkXB8RGpD31AcHC/6bOh7ioTD5pQTuiscH5HeZYfuCE+bU86ib5oTuiMcNqdxXuhucHxEakNfUxwcNycb+q4i4bA5paEvkXB8RPqUH7oDHDenGxC6Axw+XDZ+AKFXx/HDZS/makNxcLzos6G3FAmHD5fZ0I8CEo6PSAtCr4jjRd9JQegVcdic7C4fhF4Nx0ekUVHolXDcnGzoO4qD4+ZkQ+8EJBwfkdrQmw04JfDu/KsKm9NrWHownjEfhze5R6QDLt5DR6RJ6ABP8nH8wqfSNnjgOVoQj/tRuRmBc/XkYv7nz0vgtBl53OMe97jHPe5xj3vc4wvis8oDn71O5n/+9D9efR6u8u3pBH5pcDCDfHyS+42l60pf5IvijiSumu3KUwLvzb/K0d/0UJ/+9LjHPe5xj3vc4x73uMc97nGPL45L/Vs+UbwnibeL8T0avtwpsjt19bPmDVxbRTAbZFRWAAAAAElFTkSuQmCC",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHwAAAC4CAMAAAAWuXguAAAAw1BMVEUAAAC/v7+vr7+0tL+3t7+ysr+0tLmxsbqzs7u0tLuysryzs7y0tLyysryzs7yysr2zs721tby0tL20tL21tb20tL20tL2zs720tL20tL2zs720tLy0tLyzs7y0tLyzs7wcHCJjY2umpq58fIN2dn5aWmFoaHCXl6C0tL1tbXSioqmcnKRHR00qKjE5OT9xcXlVVVyvr7g0NDuAgIiOjpeTk5tLS1IhISclJSyrq7NQUFc9PUSFhY1CQkgvLzaJiZJfX2ZE3KMwAAAAQXRSTlMACBAYICgwOEBIUFhgaHB4gIePl5+nr7e/x8/X3+fv9////////////////////////////////////////////8IafYIAAAg4SURBVHja7Vxnd+o6EMRUB0hwCMW00ILpoZkaHPj/v+ohyabaq7Wxrs87J/p4pTBXdUczK4dCf+Wv/JW/8lf+YQm/KgLKaxiDHan3hJSqhADP9QSVFAK8Igo8jZjxXoDgMmnX0vwtXST4G2m3b/hb2khwut60gMDLpN0qGHCJ7vLfYMDjpNm2EQx4mjQ7BASeJc0mAYGrpNkuIPBP0uw7GPAoaTVrBAOeJK26AYErpNVXQOAF0uoYEHiNtPoJBpwF800w4C+k0bARDLiQYI4Fz5NGzYDAaTAfBQMu0fU2DgacBvNWIxjwVyHBHAlOg3k/IPCSkGCOBKfBfO70C98T3Wtp8cFjYDAfz4Rel1KkydIJfCL2rvYOBvPls+BJELxImnScwLdPYquIYO5EHseksi57LgmOHkL/g2sH8BWpLAsTgl5A8tgktTlh4Bny8wsn8AWpfRMGngfJIxUXXoSBV6BgvqZHTEQUtgSSx29SWRPW8QQYzHektigM/BUkj31SmxUG/gEG8wOpfRUGDitBNCjGhYHXoWC+oatREoUNK0E/pLYirOM0mOtO4EdSWxAGDitBX6Q2IwycBvMpyCSSwsBhJYgyiZgobBrMZ07BfE6ZhLCOw0oQZRKlK1GeeEBF9VSyipKR434E8zbIJD7YllTyNkbIZzGT8A4OK0EWk5A/as4MsV58jTwRzA0n8CHdablPLkXNpzxgw0rQ2gVD/sy67j61dQYNiElcl8FB044GLVNN07u3w5+LugOHlaDp9W8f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",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHwAAAC4CAMAAAAWuXguAAAAw1BMVEUAAAC/v7+vr7+0tL+3t7+ysr+0tLmxsbqzs7u0tLuysryzs7y0tLyysryzs7yysr2zs721tby0tL20tL21tb20tL20tL2zs720tL20tL2zs720tLy0tLyzs7y0tLyzs7wcHCJjY2umpq5aWmF8fIN2dn5oaHCXl6Cioqm0tL1tbXScnKQqKjFHR005OT9xcXlVVVyAgIivr7g0NDuOjpeTk5tLS1IhISclJSyrq7NQUFc9PUSFhY1CQkgvLzaJiZJfX2ZjByaiAAAAQXRSTlMACBAYICgwOEBIUFhgaHB4gIePl5+nr7e/x8/X3+fv9////////////////////////////////////////////8IafYIAAAoUSURBVHja7Vxpd6pIEI1bokYNLkncwQ2XaDSKUROJ/v9fNS/dgAp03wJx5sw5rz56hEtvVbe2vrv7K3/lr/wVscTTlqT+TdT7jFKptscXUq1WlfStgVOFF3UslFoxE7sV8mOlOYZSLyWjR04WW2OivES7ALFc1QOxNv7IRN8bRtc7/4/RYecuBt019KM51S5kan4N3s7/1CxEs/rZxtlLjc67JpLp53x4+mfj4Xro9NmEf3xuNCDb42kRlGsXu+y86q031UiycIZfu0r/PDgzvn/X6GLurafUXPhhF0NB/8rPwXryNR7yZNfsTfatBZfO0lI6odAfLPW9W2ihZLUOj561dPj6Rwspm0lY9II15R3tCvne8XUPqG9KljL71q6S9zDoFvbwR9OiQQ+ArXDsw1a7Wky+6Yt0O8KxB1oUMmPo6j11n3NsXdMiRK8TLYka4biZumHve6JgJ7jt7mvRCTM0KoVdcQt62EQI/s4mvkrd6EaU2JrGVR20cA9ct0wjxdY2jGG1gKqJc25sEl86NYlfabLXFuTgz+xPc/y2bW9vjCw1OPjCn9DHx41P+hou+OzDRZUNNFfv7G9SPl9n9hsp9EXXx1FA8Mbvn56hajuCdT4I/JS5dMK+2FlPiCkbY4tv8klf7M7wWtVzSi+lHZuuXM1x/vApxXYWu11Oc5UVyxTr1m+jKTrrTeHAmV418Kb91VaPvo6FbKv+sH9kpQN/x5pq3PbqqoIKLQLj8hUBeAPak45FxRNirjsTP/0pmfcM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",
  "data:image/png;base64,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",
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHwAAAC4CAMAAAAWuXguAAAAw1BMVEUAAAC/v7+vr7+0tL+3t7+ysr+0tLmxsbqzs7u0tLuysryzs7y0tLyysryzs7yysr2zs721tby0tL20tL21tb20tL20tL2zs720tL20tL2zs720tLy0tLyzs7y0tLyzs7xjY2scHCKmpq5aWmF2dn58fINoaHCXl6C0tL1tbXScnKQqKjFHR005OT9VVVxxcXmvr7g0NDuAgIiOjpeTk5tLS1IhISclJSyrq7NQUFc9PUSFhY1CQkgvLzaJiZJfX2aioqkgcmVDAAAAQXRSTlMACBAYICgwOEBIUFhgaHB4gIePl5+nr7e/x8/X3+fv9////////////////////////////////////////////8IafYIAAApISURBVHja7Vx5d7JOD8WlVq1V3LWuuFcrUnGtuHz/T/WzM4CoTBKWvue85zzzZytcJswkN8kdJOnf+Df+jX/jacSSyaRsj0wy8b9BTcmVWmfiMmpVOf3yd8Av2Wp7gox6/vUPkFPF5oQ22uW3SJjI8Xxr4mW0i6HNP119uvtO1z9H9jjo06dfNDKhQH/c3VQfdI2j4jIM9VPXnL9sBoZPOaFX3bkCj2P/4HiA5lsQ6EjxdqfDfqtQxmY9vOFXY76xXxvWTabnmUIfW3VlLz2/tpetO4zXitcxP1gXV6I+oKMV/9B38B9x7+7MNLnWVfyOr55p+qRH7ITpSE/fiv+xHfKbdFK+sM9KsLHXvKOb2DtDCTrmF6/oLxx7fFSCj63uDT3C19p4q4QxNie+6oixvhwmto3eIMXZLPdpYWHb6BXKYmMkafethDc2POK+4+B19sO1EuY47thrj9GM/qmEO9Ykw8eY0cebkMGVAUNPw+AF9qN52NjKhvn5D8LEF+R7GmQf+IVPnU28RzD6sb+82ExjqRJ84QGbOp84Gk223Se2OlVRL49NnS11DWFM29HOjatfVMrU68geR954fydKFaZzwtSFtOaF/Rt8f5vBXWZQqzmTKG0PorP4JoOMUYeun9m0tC7bGVEyX7f+OgJtxp5XBM4SBBV30pNO4cFTxksmOvTOZpDdo+yfG2zNTCZlFycdN2e/x+wuCC9p5lmBi7v8/jl3CsJpgAasujPg4AuI3fhy7aRh1zxGbtAGXvkaM3pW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",
  "data:image/png;base64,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",
  "data:image/png;base64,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",
];

// ---------- categorias ----------
export const categories = guarded(async () => {
  return [
    ...SECTIONS.map(([id, title]) => ({ id, title, ref: id })),
    { id: "emision", title: "En emisión", ref: "emision" },
    ...GENRES.map(([slug, title]) => ({ id: "genero-" + slug, title, ref: "doramas:" + slug })),
    ...GENRES.map(([slug, title]) => ({ id: "peliculas-" + slug, title: "Películas · " + title, ref: "peliculas:" + slug })),
  ];
});

// ---------- browse ----------
export const browse = guarded(async (ref, cursor) => {
  const page = Number(cursor) || 1;
  const { items, more } = await listPage(ref, page);
  return { items, next: more ? String(page + 1) : undefined };
});

// ---------- fichas ----------
// Ficha de un titulo a partir de su item, con las imagenes mas grandes.
function infoOf(d) {
  const { title, overview, genres, year, runtimeMinutes, ids } = itemOf(d);
  return { ids, title, overview, genres, year, runtimeMinutes, poster: image(d.poster_path, "w500"), backdrop: image(d.backdrop_path, "w1280") };
}

async function movieDetail(ref) {
  const slug = ref.slice("peliculas/".length);
  const { movie } = await api(`query($slug: String!) { movie: detailMovie(filter: { slug: $slug }) { ${MOVIE_FIELDS} } }`, { slug });
  if (!movie) throw failure("gone", "no existe la pelicula " + slug);
  looked.set(ref, itemOf(movie));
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
        pageInfo { hasNextPage } items { _id slug season_number episode_number still_path air_date overview count_links }
      }
    }`, { id: serieId, season, page });
    list.push(...eps.items);
    if (!eps.pageInfo.hasNextPage) break;
  }
  return list;
}

// El sitio lista tambien los capitulos anunciados que aun no tienen video. `count_links` dice cuantos enlaces
// hay, pero en temporadas enteras llega en null aunque tengan video: el total de la serie si los cuenta.
async function withVideo(serie, list) {
  const counted = list.filter((e) => e.count_links);
  const unknown = list.filter((e) => e.count_links == null);
  const missing = (serie.number_of_episodes_online || 0) - counted.length;
  if (missing <= 0) return counted;
  return [...counted, ...(unknown.length <= missing ? unknown : await findUploaded(serie._id, unknown, missing))];
}

// Cuales de los capitulos sin contar tienen video. La API solo deja mirar los enlaces de 15 capitulos por minuto:
// como se suben en orden, en cada temporada se busca el ultimo partiendo por la mitad, y se recuerda.
const UPLOADED_TTL = 7 * 24 * 60 * 60 * 1000;
async function findUploaded(serieId, unknown, missing) {
  const key = "sin-contar:" + serieId;
  const state = `${missing}/${unknown.length}`;
  const kept = JSON.parse(kino.storage.get(key) || "null");
  if (kept?.state === state) return unknown.filter((e) => kept.ids.includes(e._id));
  const seasons = [...new Set(unknown.map((e) => e.season_number))].map((n) => {
    const list = unknown.filter((e) => e.season_number === n);
    // Los `from` primeros tienen video; desde `to` no lo tienen.
    return { list, from: 0, to: list.length };
  });
  const uploaded = () => seasons.flatMap(({ list, from }) => list.slice(0, from));
  try {
    for (let open = seasons; open.length; open = seasons.filter((s) => s.from < s.to)) {
      const middle = ({ from, to }) => (from + to) >> 1;
      const links = await api("query {" + open.map((s, i) =>
        ` e${i}: getEpisodeLinks(id: ${JSON.stringify(s.list[middle(s)]._id)}) { links_online { server } }`).join("") + " }", undefined, 4000);
      open.forEach((s, i) => {
        if (links["e" + i]?.links_online?.length) s.from = middle(s) + 1;
        else s.to = middle(s);
      });
    }
    kino.storage.set(key, JSON.stringify({ state, ids: uploaded().map((e) => e._id) }), { ttlMs: UPLOADED_TTL });
  } catch (e) {
    // Se queda con los que ya se sabe que tienen video.
    log("capitulos sin contar:", e.code || "", e.message);
  }
  return uploaded();
}

export const episodes = guarded(async (ref) => {
  // Las variedades llevan su seccion en el ref ("variedades/slug"); un dorama es solo el slug.
  const slug = ref.slice(ref.indexOf("/") + 1);
  const { serie } = await api(`query($slug: String!) { serie: detailDorama(filter: { slug: $slug }) { ${DORAMA_FIELDS} } }`, { slug });
  if (!serie) throw failure("gone", "no existe la serie " + slug);
  for (const key of [ref, slug]) looked.set(key, itemOf(serie));
  const seasons = [...new Set((serie.seasons || []).map((x) => x.season_number))];
  const lists = await Promise.all((seasons.length ? seasons : [1]).map((n) => seasonEpisodes(serie._id, n)));
  const all = lists.flat().sort((a, b) => a.season_number - b.season_number || a.episode_number - b.episode_number);
  const chapters = (await withVideo(serie, all)).map(episodeOf).sort((a, b) => a.season - b.season || a.number - b.number);
  if (!chapters.length) throw failure(isSoon(itemOf(serie)) ? "soonSeries" : "noChapters", "serie sin capitulos: " + slug);
  for (const name of new Set(chapters.map((e) => serieOf(e.ref)))) rememberSerie(name, ref);
  const { runtimeMinutes, ...info } = infoOf(serie);
  return {
    series: { ...info, id: slug },
    episodes: chapters,
  };
});

// ---------- resolve ----------
// Servidores que sabemos reproducir, el mejor primero. Si el video no esta en su HTML hay que
// abrirlos en el navegador oculto. Fuera de la lista:
// bysefujedu.com (captcha), do7go.com (verificacion de Cloudflare) y primeload.co, que da por WebSocket
// un permiso para cada trozo de video: fuera de su pagina responde 403.
const SERVERS = ["voe.sx", "callistanise.com", "uqload.vc", "ok.ru", "streamtape.com", "m1xdrop.bz", "ghbrisk.com"];
// Audio de cada enlace, segun la tabla de idiomas del sitio.
const LANGUAGES = {
  38: "Latino", 37: "Castellano", 192: "Subtitulado", 13109: "Coreano", 13110: "Japonés", 13111: "Mandarín",
  13112: "Tailandés", 13113: "Filipino", 13114: "Indonesio", 36: "Inglés", 343422: "Vietnamita", 1327: "Portugués",
};
const isSpanish = ({ lang }) => lang === "38" || lang === "37";
const serverLabel = ({ host, lang, height }) => (LANGUAGES[lang] ? LANGUAGES[lang] + " · " : "") + host + (height ? ` · ${height}p` : "");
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

// ok.ru escribe en su pagina las calidades que tiene; es el unico donde se ha visto 1080p. De los demas no
// se sabe sin abrir el video: casi todos dan 720p, y uqload suele quedarse en 360p.
const OK_HEIGHTS = { ultra: 2160, quad: 1440, full: 1080, hd: 720, sd: 480, low: 360, lowest: 240, mobile: 144 };
function okHeight(html) {
  const names = [...html.matchAll(/name\\?(?:"|&quot;):\\?(?:"|&quot;)([a-z]+)\\?(?:"|&quot;)/g)].map((m) => OK_HEIGHTS[m[1]] || 0);
  return Math.max(0, ...names) || undefined;
}
const expectedHeight = ({ host, height }) => height || (host === "uqload.vc" ? 360 : 720);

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
      const lang = String(l.lang ?? "");
      if (!isSpanish(found.get(url) || {})) found.set(url, { url, host: new URL(url).host, lang });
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
      if (page.status !== "fulfilled") continue;
      const flight = flightOf(page.value);
      addLinks(found, arraysOf(flight, "initialLinks")[0]);
      const serie = flight.match(/"serie_slug":"([^"]+)"/)?.[1];
      if (serie && !kino.storage.get("serie:" + serieOf(ref))) rememberSerie(serieOf(ref), serie);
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

  const servers = [...found.values()].filter((s) => SERVERS.includes(s.host)).map((s) => ({ ...s }));
  const hosts = [...new Set([...found.values()].map((s) => s.host))].join(", ");
  if (!servers.length) throw failure(isMovie ? "rotating" : "unsupported", "sin servidor compatible: " + hosts);
  // Se leen todos a la vez para no ofrecer como copia un archivo borrado.
  const pages = new Map(servers.map((s) => [s.url, readServer(s.url)]));
  const deleted = new Set();
  for (const [url, page] of pages) page.catch(() => deleted.add(url));
  await Promise.all(servers.filter((s) => s.host === "ok.ru").map(async (s) => {
    s.height = okHeight(await pages.get(s.url).catch(() => ""));
  }));
  // Primero el español, luego los que no acaban de fallar, y entre ellos el de mas calidad. Solo ordena:
  // hay titulos viejos que no pasan de 480p o 360p. A igual resolucion gana voe, que comprime menos el video.
  const failed = ({ host }) => serverRank(host) === 2;
  const isVoe = ({ host }) => host === "voe.sx";
  servers.sort((a, b) => isSpanish(b) - isSpanish(a) || failed(a) - failed(b) || expectedHeight(b) - expectedHeight(a)
    || isVoe(b) - isVoe(a) || serverRank(a.host) - serverRank(b.host) || SERVERS.indexOf(a.host) - SERVERS.indexOf(b.host));
  let captures = 0;
  let background = false;
  let notice = "deleted";
  for (const [i, server] of servers.entries()) {
    const { url, host } = server;
    const label = serverLabel(server);
    if (captures >= MAX_CAPTURES) break;
    try {
      const stream = await resolveServer(url, pages.get(url));
      noteServer(host, true);
      if (!background) await tryKeepPlace("started", ref);
      // Si la conexion va lenta, Kino pasa solo a una copia cuyo nombre diga una calidad menor: la calidad
      // no se escribe en las copias de otro idioma, para que no cambie el audio sin avisar.
      return {
        ...stream,
        label,
        alternatives: [
          ...(stream.alternatives || []).map((copy) => ({ ...copy, label })),
          ...servers.slice(i + 1).filter((s) => !deleted.has(s.url)).map((s) => ({ label: serverLabel(s.lang === server.lang ? s : { ...s, height: 0 }), ref: `${ref}|${s.url}` })),
        ].slice(0, 8),
      };
    } catch (e) {
      log(host, "fallo:", e.code, e.message);
      // Si hay varios motivos se cuenta el mas util: permiso, servidor caido y, solo si fueron todos, borrado.
      if (notice !== "browser" && e.code !== "not_found") notice = videoNotice(e);
      // Sin navegador oculto (o sin su permiso) aun sirven los que traen el video en su HTML.
      // `not_allowed` es ademas la señal de que Kino comprueba el titulo sin que nadie lo reproduzca.
      if (e.code === "not_allowed") background = true;
      if (e.code === "browser_unavailable" || e.code === "not_allowed") continue;
      if (e.code !== "not_found") captures++;
      // Un archivo borrado o el navegador ocupado no dicen nada del servidor.
      if (e.code !== "not_found" && e.code !== "busy") noteServer(host, false);
    }
  }
  throw failure(isMovie && notice !== "browser" ? "rotating" : notice, "ningun servidor dio video: " + hosts);
});

// Kino 1.3 avisa de los capitulos nuevos de los favoritos. Antes prueba `resolve` en segundo plano, donde no
// hay navegador oculto y casi ningun servidor responde; con `prepare` exportado se fia de `episodes`, que
// solo lista capitulos con video.
export async function prepare() {}

// El enlace es https://embedshortener.co/e/<JWT>: su payload trae en base64 la URL real del servidor.
function decodeVideoLink(link) {
  const payload = link.slice(link.lastIndexOf("/") + 1).split(".")[1];
  return atob(JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).link);
}
