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

export const home = guarded(async () => {
  return (await frontPage()).rows;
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

async function airingSeries(timeoutMs) {
  const fields = DORAMA_FIELDS.replace("status emision", "status emision pause emision_days");
  const page = (n) => `paginationDorama(page: ${n}, limit: 100, sort: _ID_DESC, filter: { emision: true }) { items { ${fields} } }`;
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
    item, premiere, serieId: d._id, season: season.season_number, daily: days.includes("A Diario"),
    days: days.map((day) => WEEK.indexOf(day)).filter((n) => n >= 0),
  };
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

// Destacados y filas de una pestaña: los usan la seccion y la pantalla propia.
async function tabPage(tab) {
  if (tab === "calendario") return calendarPage();
  if (tab === "inicio") {
    const { rows, stars, soon } = await frontPage();
    return { stars, rows: withItems([...rows, { id: "proximos", title: "Próximos estrenos", items: soon }]) };
  }
  const kind = { doramas: "doramas", peliculas: "peliculas", variedades: "entretenimiento" }[tab];
  const [top, ...lists] = await listRows([
    { ref: tab + "::::POPULARITY_DESC", title: "Top 10 más populares", genre: kind },
    { ref: tab, title: tab === "variedades" ? "Todas las variedades" : "Más recientes", genre: kind },
    ...(tab === "doramas" ? [{ ref: "emision", title: "En emisión", genre: kind }] : []),
    ...TAB_GENRES[tab].map((slug) => ({ ref: `${tab}:${slug}`, title: genreName(slug), genre: kind })),
  ]);
  const rows = filledRows([{ ...top, id: "top", ref: undefined, items: top.items.slice(0, TOP_SPARE) }, ...lists], tab);
  return { stars: (rows.find((row) => row.id === tab) || rows[0]).items.filter((i) => i.backdrop && !isSoon(i)), rows };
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

// A medianoche el calendario ya no vale: "hoy" es otro dia.
const readyPage = (tab) => {
  const kept = pages.get(tab);
  return kept && (tab !== "calendario" || dateKey(new Date(kept.at)) === dateKey(new Date())) ? kept : undefined;
};

async function loadPage(tab) {
  const kept = readyPage(tab);
  if (kept && Date.now() - kept.at < PAGE_TTL) return kept.page;
  const page = await tabPage(tab);
  pages.set(tab, { page, at: Date.now() });
  return page;
}

// En la TV, con la pantalla ya abierta, un temporizador carga las demas pestañas de una en una: al pulsarlas abren al
// momento. Si una falla se deja de insistir un rato; al pulsarla se vuelve a pedir.
let stoppedAt = 0;
const nextTab = () => (Date.now() - stoppedAt < PAGE_TTL ? undefined : TABS.find(({ id }) => !readyPage(id))?.id);
async function loadAhead() {
  const tab = nextTab();
  try {
    if (tab) await fullPage(tab);
  } catch (e) {
    stoppedAt = Date.now();
    log("adelantar", tab, "fallo:", e.code || "", e.message);
  }
  // Se dibuja otra vez solo al terminar, para quitar el temporizador.
  return nextTab() ? null : { state: { ahead: Date.now() } };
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
// Kino lo dibuja alrededor de todo lo que ocupa la pestaña. Al pulsar, la raya cambia y sale la barra de carga sin esperar al plugin.
function tabLink({ id, label }, chosen, event = "tab") {
  const key = (event === "tab" ? "ir-" : event + "-") + id;
  const on = id === chosen;
  return {
    type: "Stack", key, height: 40, borderRadius: "medium",
    onTap: { event, arg: id, ...(event === "tab" && !on ? { ui: [{ hide: "raya-" + chosen }, { show: "raya-" + id }, { show: "cargando" }] } : {}) },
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
  if (page.full) return page.full;
  let rows = page.rows;
  if (tab === "inicio") {
    const all = [...(page.stars.length ? [{ id: "destacados", title: "Destacados", items: page.stars }] : []), ...rows];
    const first = FIRST_ROWS.map((id) => all.find((row) => row.id === id)).filter(Boolean);
    rows = [...first, ...all.filter((row) => !first.includes(row))].map((row) => ({ ...row, title: ROW_TITLES[row.id] || row.title }));
  }
  rows = withItems(rows.map((row) => ({ ...row, items: row.items.filter((i) => i.backdrop || i.poster).slice(0, tab === "calendario" ? DAY_CARDS : isTop(row) ? TOP_SPARE : ROW_CARDS) })));
  await lookUp(rows.flatMap((row) => row.items).filter((i) => !i.overview).map((i) => i.ref));
  page.full = rows.map((row) => ({ ...row, items: row.items.map((item) => fillItem(item, looked.get(item.ref))) }));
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
  const note = item.note || cardNote(item);
  const bar = item.fraction > 0;
  return {
    type: "Stack", key, width: 200, borderRadius: "medium", onTap: pressCard(item, tv && key), ...(tv ? { focusData: focusOf(item) } : {}),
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
  const { rows } = await frontPage();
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
    ...(view && nextTab() ? { every: { ms: 1000, event: "adelantar" } } : {}),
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
    if (!next) return kino.progress.set({ id, fraction: 1, done: true, resume: place });
    // `after` es el capitulo que termino: el historial de Kino lo seguira dando hasta que se abra el siguiente.
    return kino.progress.set({ id, fraction: 0, done: false, label: "Sigue: " + chapterName(next.season, next.number), resume: { ...place, season: next.season, episode: next.number, after: `${season}x${episode}` } });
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

async function shelfRow() {
  if (!canKeepPlace()) return [];
  try {
    const places = (await kino.progress.list({ limit: 100 })).filter((p) => !p.done && isPlace(p)).slice(0, ROW_CARDS);
    if (!places.length) return [];
    for (const p of places) readCard(p.resume.ref);
    const [list] = await Promise.all([kinoHistory(), lookUp(places.map((p) => p.resume.ref))]);
    const matches = matchHistory(places, list);
    const current = await Promise.all(places.map((p) => withHistory(p, matches.get(p.id)).catch(() => p)));
    const items = current.filter((p) => !p.done).map((p) => {
      const item = looked.get(p.resume.ref);
      if (item && (item.backdrop || item.poster)) return { ...item, note: p.label, fraction: p.fraction };
      log("seguir viendo: sin ficha", p.resume.ref);
      return null;
    }).filter(Boolean);
    log(`seguir viendo: ${items.length} titulos, ${matches.size} con historial de Kino (${list.length} vistos)`);
    return withItems([{ id: "seguir", title: "Seguir viendo", items }]);
  } catch (e) {
    log("seguir viendo:", e.code || "", e.message);
    return [];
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

// El dia de la semana se queda puesto aunque la serie pare. Si sus capitulos pendientes llevan fecha, el
// siguiente tiene que tocar ya (el sitio va a veces un dia por detras de Asia) o llevar menos de dos semanas de retraso.
async function reallyDue(plans, now) {
  if (!plans.length) return [];
  const found = await api("query {" + plans.map((p, i) =>
    ` t${i}: paginationEpisode(page: 1, limit: 100, sort: NUMBER_ASC, filter: { serie_id: ${JSON.stringify(p.serieId)}, season_number: ${Number(p.season)} }) { items { slug season_number episode_number air_date count_links } }`).join("") + " }", undefined, NEWS_WAIT);
  const [from, to] = [dateKey(addDays(now, -14)), dateKey(addDays(now, 1))];
  return plans.filter((_, i) => {
    const dates = (found["t" + i]?.items || []).filter((e) => !e.count_links).map((e) => episodeOf(e).airDate).filter(Boolean).sort();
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
  const [shelf, rows] = await Promise.all([tab === "inicio" ? shelfRow() : [], fullPage(tab)]);
  return allowedRows([...shelf, ...rows], unlocked);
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

async function answerEvent({ name, arg, value, state, device, caps, adultsUnlocked }) {
  if (name === "soon") {
    try {
      return await soonAnswer(tabOf(state.tab), arg);
    } catch (e) {
      return { toast: noticeText(e) };
    }
  }
  // De vuelta del reproductor: se dibuja otra vez para poner al dia "Seguir viendo".
  if (name === "show") {
    history.at = 0;
    // Las demas pestañas no cambian al volver.
    return ["inicio", "calendario"].includes(tabOf(state.tab)) ? { state: { shown: Date.now() } } : null;
  }
  if (name === "adelantar") return loadAhead();
  if (name === "abrir") {
    const { key, go } = JSON.parse(arg);
    return { state: { opened: key }, go };
  }
  if (name === "dia") return { state: { day: Number(arg) } };
  if (name === "ajuste") return tuneCalendar(arg, value, state);
  if (FILTER_EVENTS.includes(name) || (name === "retry" && state.filter)) {
    const answer = await filterAnswer({ name, arg, state, tv: followsFocus(device, caps), unlocked: adultsUnlocked });
    return answer?.state ? { ...answer, state: { opened: null, ...answer.state } } : answer;
  }
  if (!["open", "tab", "retry"].includes(name)) return null;
  const tab = tabOf(name === "tab" ? value || arg : state.tab);
  try {
    await loadPage(tab);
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
const SHADE_TOP = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAABQAAAABACAYAAABFhNo8AAACC0lEQVR42u3DvQoIAACF0c9fRJIkSUlKSkkppZRSSillUMqgDMqgDAZlMBgMBoPBYDAYDAaLF/QcbufUqfqrqqqqqs7uj6qqqqo6u9+qqqqq6ux+qaqqqqqz+6mqqqqqzu6Hqqqqqjq776qqqqrq7L6pqqqqqrP7qqqqqqrO7ouqqqqqOrvPqqqqqursPqmqqqqqs/uoqqqqqs7ug6qqqqo6u/eqqqqq6uzeqaqqqqqze6uqqqqqzu6Nqqqqqjq716qqqqrq7F6pqqqqqrN7qaqqqqrO7oWqqqqqOrvnqqqqqursnqmqqqqqs3uqqqqqqs7uiaqqqqo6u8eqqqqq6uweqaqqqqqze6iqqqqqzu6Bqqqqqjq7+6qqqqrq7O6pqqqqqrO7q6qqqqrO7o6qqqqqOrvbqqqqqursbqmqqqqqs7upqqqqqs7uhqqqqqo6u+uqqqqq6uyuqaqqqqqzu6qqqqqqzu6Kqqqqqjq7y6qqqqrq7C6pqqqqqrO7qKqqqqrO7oKqqqqqOrvzqqqqqurszqmqqqqqszurqqqqqs7ujKqqqqo6u9Oqqqqq6uxOqaqqqqqzO6mqqqqqzu6Eqqqqqjq746qqqqrq7I6pqqqqqrM7qqqqqqrO7oiqqqqqOrvDqqqqqursDqmqqqqqszuoqqqqqs7ugKqqqqo6GwAAAAAAAAAAAPjv/AM0Jbo47/CycQAAAABJRU5ErkJggg==";
const SHADE_BOTTOM = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAABQAAAABACAYAAABFhNo8AAACbklEQVR42u3YkVaEAQCE0ZUg+SVIkiBJgiQJkiBZCZIkSJIgSYIkCVaSIEmClSRIgiQJkiRIkiBJgqDOvMacO+fceYhvNAzDCAAAAADolJsBAAAAADolAM4CAAAAAJ0SAM3MzMzMzMzMzKx0CYBzAAAAAECnBMB5AAAAAKBTAuACAAAAANApAXARAAAAAOiUALgEAAAAAHRKAFwGAAAAADolAK4AAAAAAJ0SAFcBAAAAgE4JgGsAAAAAQKcEwHUAAAAAoFMC4AYAAAAA0CkBcBMAAAAA6JQAuAUAAAAAdEoAHAMAAAAAnRIAtwEAAACATgmAOwAAAABApwTAXQAAAACgUwLgHgAAAADQKQFwHwAAAADolAB4AAAAAAB0SgA8BAAAAAA6JQAeAQAAAACdEgCPAQAAAIBOCYAnAAAAAECnBMBTAAAAAKBTAuAZAAAAANApAfAcAAAAAOiUADgBAAAAADolAF4AAAAAAJ0SAC8BAAAAgE4JgFcAAAAAQKcEwGsAAAAAoFMC4A0AAAAA0CkBcAoAAAAAdEoAvAUAAAAAOiUA3gEAAAAAnRIA7wEAAACATgmADwAAAABApwTARwAAAACgUwLgEwAAAADQKQHwGQAAAADolAD4AgAAAAB0SgB8BQAAAAA6JQC+AQAAAACdEgDfAQAAAIBOCYAfAAAAAECnBMBPAAAAAKBTAuAXAAAAANApAfAbAAAAAOiUAPgDAAAAAHRKAPwFAAAAADolAP4BAAAAAJ0EQAAAAAAQAAEAAAAAARAAAAAAEAABAAAAAAEQAAAAABAAAQAAAAABEAAAAAAEQAAAAACgyT/ZkWCZj69QswAAAABJRU5ErkJggg==";
// Velo de la portada de TV: oscurece la izquierda, el pie y la cabecera sobre la imagen completa.
const SHADE_TV = "data:image/png;base64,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";
// Puestos del Top 10, del 1 al 10.
const TOP_NUMBERS = [
  "data:image/png;base64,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",
  "data:image/png;base64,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",
  "data:image/png;base64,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",
  "data:image/png;base64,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",
  "data:image/png;base64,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",
  "data:image/png;base64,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",
  "data:image/png;base64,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",
  "data:image/png;base64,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",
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
  for (const key of [ref, slug]) looked.set(key, itemOf(serie));
  const seasons = [...new Set((serie.seasons || []).map((x) => x.season_number))];
  const lists = await Promise.all((seasons.length ? seasons : [1]).map((n) => seasonEpisodes(serie._id, n)));
  const chapters = lists.flat().sort((a, b) => a.season - b.season || a.number - b.number);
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
