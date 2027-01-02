// Pruebas de plugin.js sin red: el sitio, sus servidores y Kino se simulan.
//   node --test test/plugin.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Cada carga es un motor nuevo de Kino: la memoria del plugin empieza vacia y solo queda el almacen.
const SOURCE = readFileSync(new URL("../plugin.js", import.meta.url), "utf8");
let loads = 0;
const load = () => import("data:text/javascript;charset=utf-8," + encodeURIComponent(
  `${SOURCE}\nexport { decodeVideoLink, unpack, matchHistory };\n// ${loads++}`));

const MINUTE = 60 * 1000;
const kinoError = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });

// `site` y `api` responden { status, body } o lanzan; sin ellos, ese servidor esta caido.
function fakeKino({ site, api, storage = new Map(), other } = {}) {
  const requests = [];
  globalThis.kino = {
    log() {},
    error: kinoError,
    storage: { get: (k) => storage.get(k) ?? null, set: (k, v) => void storage.set(k, v) },
    async fetch(url, init = {}) {
      requests.push({ url, timeoutMs: init.timeoutMs });
      const answer = url === "https://doramasia.com" ? site : url.startsWith("https://user-api.") ? api : other;
      if (!answer) throw kinoError("network", "caido");
      const { status = 200, body } = await answer(url, init);
      return { ok: status < 400, status, text: async () => body };
    },
    browser: { capture: async () => { throw kinoError("browser_unavailable", "sin navegador"); } },
  };
  return { requests, storage };
}

const dorama = (slug, more) => ({ __typename: "Dorama", slug, name: slug, name_es: "Serie " + slug, poster_path: "/p.jpg", backdrop_path: "/b.jpg", number_of_episodes_online: 3, ...more });
const movie = (slug) => ({ __typename: "Movie", slug, name: slug, name_es: "Película " + slug, poster_path: "/p.jpg" });

function sitePage(data) {
  const flight = Object.entries(data).map(([key, list]) => `"${key}":${JSON.stringify(list)}`).join(",");
  return `<script>self.__next_f.push(${JSON.stringify([1, flight])})</script>`;
}
const goodSite = async () => ({ body: sitePage({ initialDoramas: [dorama("uno"), dorama("dos")], list: [dorama("uno")], initialUpcoming: [movie("futura")] }) });
const brokenSite = async () => ({ status: 503, body: "" });
const goodApi = async (url, { body }) => {
  const { query } = JSON.parse(body);
  const items = [query.includes("paginationMovie") ? movie("peli") : dorama("lista")];
  return { body: JSON.stringify({ data: { list: { pageInfo: { hasNextPage: false }, items } } }) };
};

const ids = (rows) => rows.map((row) => row.id);
function age(storage, ms) {
  const kept = JSON.parse(storage.get("portada2"));
  storage.set("portada2", JSON.stringify({ ...kept, at: kept.at - ms }));
}

test("la portada del sitio se guarda y se reutiliza mientras es reciente", async () => {
  const { storage, requests } = fakeKino({ site: goodSite, api: goodApi });
  const rows = await (await load()).home();
  assert.deepEqual(ids(rows), ["doramas", "peliculas"]);
  const before = requests.length;
  assert.deepEqual(JSON.stringify(await (await load()).home()), JSON.stringify(rows));
  assert.equal(requests.length, before);
  age(storage, 11 * MINUTE);
  await (await load()).home();
  assert.ok(requests.length > before);
});

test("con el sitio caido se muestra la ultima portada buena", async () => {
  const { storage } = fakeKino({ site: goodSite, api: goodApi });
  const rows = await (await load()).home();
  age(storage, 24 * 60 * MINUTE);
  for (const site of [undefined, brokenSite, async () => ({ body: "<h1>Mantenimiento</h1>" })]) {
    const saved = storage.get("portada2");
    fakeKino({ site, api: goodApi, storage });
    assert.equal(JSON.stringify(await (await load()).home()), JSON.stringify(rows));
    assert.equal(storage.get("portada2"), saved);
  }
});

test("si solo fallan las peliculas se conservan las guardadas", async () => {
  const { storage } = fakeKino({ site: goodSite, api: goodApi });
  await (await load()).home();
  age(storage, 11 * MINUTE);
  fakeKino({ site: goodSite, storage });
  assert.deepEqual(ids(await (await load()).home()), ["doramas", "peliculas"]);
});

test("sin copia guardada la portada se arma con las listas", async () => {
  const { storage } = fakeKino({ site: brokenSite, api: goodApi });
  const plugin = await load();
  assert.deepEqual(ids(await plugin.home()), ["doramas", "emision", "peliculas", "variedades"]);
  assert.equal(storage.has("portada2"), false);
  assert.equal((await plugin.section({ tab: "inicio" })).rows[0].id, "destacados");
});

test("sin sitio, listas ni copia sale el motivo de la caida", async () => {
  fakeKino({ site: brokenSite });
  await assert.rejects((await load()).home(), (e) => e.code === "unavailable" && /fuera de servicio/.test(e.userMessage));
});

test("la pantalla de TV tambien abre con la portada guardada", async () => {
  const { storage } = fakeKino({ site: goodSite, api: goodApi });
  await (await load()).home();
  age(storage, 24 * 60 * MINUTE);
  fakeKino({ storage });
  const plugin = await load();
  const device = { device: "tv", caps: ["immersive", "focusDetails"] };
  const { state } = await plugin.screenEvent({ name: "open", state: {}, ...device });
  assert.equal(state.failed, null);
  assert.match(JSON.stringify(await plugin.screen({ state, ...device })), /Serie uno/);
});

test("una copia ilegible o un almacen lleno no impiden la portada", async () => {
  fakeKino({ site: goodSite, api: goodApi, storage: new Map([["portada2", "{roto"]]) });
  kino.storage.set = () => { throw kinoError("too_large", "lleno"); };
  assert.equal((await (await load()).home()).length, 2);
});

test("las esperas encadenadas caben en los limites de Kino", async () => {
  // Con todo caido salen todas las peticiones del peor caso: la web y despues las listas.
  const { requests } = fakeKino();
  const plugin = await load();
  await assert.rejects(plugin.home());
  const waits = (site) => requests.filter((r) => (r.url === "https://doramasia.com") === site).map((r) => r.timeoutMs);
  assert.equal(waits(false).length, 4);
  assert.ok(Math.max(...waits(true)) + Math.max(...waits(false)) < 18000);
  requests.length = 0;
  await assert.rejects(plugin.search({ q: "love" }));
  assert.ok(requests[0].timeoutMs < 15000);
});

const b64url = (value) => Buffer.from(value).toString("base64url");
const shortLink = (url) => `https://embedshortener.co/e/x.${b64url(JSON.stringify({ link: Buffer.from(url).toString("base64") }))}.y`;

test("decodeVideoLink saca la direccion real del enlace corto", async () => {
  fakeKino();
  const { decodeVideoLink } = await load();
  for (const url of ["https://voe.sx/e/abc", "https://ok.ru/videoembed/1?a=~~~&b=%C3%BF"]) {
    assert.equal(decodeVideoLink(shortLink(url)), url);
  }
});

test("unpack descomprime el script de los servidores", async () => {
  fakeKino();
  const { unpack } = await load();
  const packed = (code, base, words) => `eval(function(p,a,c,k,e,d){return p}('${code}',${base},${words.length},'${words.join("|")}'.split('|')))`;
  assert.equal(unpack(packed('0:"1://2.3/4.5"', 36, ["file", "https", "cdn", "com", "video", "m3u8"])), 'file:"https://cdn.com/video.m3u8"');
  // En base 62 las mayusculas siguen a las minusculas: A es 36, y una palabra vacia se queda como esta.
  const words = Array(63).fill("");
  words[36] = "treintayseis";
  words[62] = "sesentaydos";
  assert.equal(unpack(packed("A 10 b", 62, words)), "treintayseis sesentaydos b");
  assert.equal(unpack("<html></html>"), "");
});

test("matchHistory empareja por nombre, tipo y año", async () => {
  const { storage } = fakeKino();
  const { matchHistory } = await load();
  const place = (ref, name, more) => ({ id: ref.replace("/", "~"), resume: { ref, name, at: Date.now(), ...more } });
  const entry = (title, kind, more) => ({ title, kind, ...more });

  const serie = place("amor-real", "Amor Real");
  const film = place("peliculas/amor-real", "Amor Real");
  const seen = [entry("¡Amor real!", "movie"), entry("amor  REAL", "series")];
  const found = matchHistory([serie, film], seen);
  assert.equal(found.get(serie.id), seen[1]);
  assert.equal(found.get(film.id), seen[0]);
  assert.equal(matchHistory([serie], [entry("Otra", "series")]).size, 0);

  // Con otro nombre, vale si es lo ultimo de ambos lados y coinciden el dia y el capitulo.
  const day = 24 * 60 * MINUTE;
  const last = place("nombre-local", "Nombre local", { season: 1, episode: 4 });
  const other = entry("Kino Name", "series", { season: 1, episode: 4, watchedAtMs: Math.floor(last.resume.at / day) * day });
  assert.equal(matchHistory([last], [{ ...other, episode: 5 }]).size, 0);
  assert.equal(matchHistory([last], [other]).get(last.id), other);
  assert.equal(storage.get("historial:nombre-local"), "Kino Name");
});

// ---------- 1.6.0 ----------
const homeSite = async () => ({ body: sitePage({
  initialDoramas: [dorama("uno"), dorama("adulta", { labels: [{ slug: "18" }] })],
  initialEpisodes: ["uno", "adulta"].map((slug) => ({ slug: slug + "-1x4", name: slug + " 1x4", season_number: 1, episode_number: 4, serie_backdrop_path: "/b.jpg" })),
  doramas: [dorama("uno"), dorama("dos")], list: [dorama("uno")],
}) });

test("las secciones del Inicio salen de la portada y caben en 8 s", async () => {
  const { requests } = fakeKino({ site: homeSite, api: goodApi });
  const plugin = await load();
  for (const id of ["capitulos", "top", "peliculas", "portada"]) {
    const { root } = await plugin.homeSection({ id, tab: "doramas" });
    assert.match(JSON.stringify(root), /"go":\{"title"/, id);
  }
  assert.equal(await plugin.homeSection({ id: "emision", tab: "doramas" }), null);
  const down = fakeKino().requests;
  await assert.rejects((await load()).homeSection({ id: "top", tab: "doramas" }));
  const waits = (site) => down.filter((r) => (r.url === "https://doramasia.com") === site).map((r) => r.timeoutMs);
  assert.ok(Math.max(...waits(true)) + Math.max(...waits(false)) < 8000);
  assert.ok(requests.length);
});

test("el widget muestra los capitulos nuevos sin los +18", async () => {
  fakeKino({ site: homeSite, api: goodApi });
  const { title, items } = await (await load()).widget();
  assert.equal(title, "Nuevos capítulos");
  assert.deepEqual(items.map((i) => [i.ref, i.subtitle]), [["uno", "Temporada 1 · Capítulo 4"]]);
});

test("el buscador no lista peliculas sin estrenar", async () => {
  const api = async () => ({ body: JSON.stringify({ data: { doramas: { items: [] }, movies: { items: [movie("lista"), { ...movie("futura"), commingSoon: true }] } } }) });
  fakeKino({ api });
  assert.deepEqual((await (await load()).search({ q: "peli" })).map((i) => i.id), ["lista"]);
});

// Un capitulo con un servidor que necesita el navegador y otro que trae el video en su HTML.
function chapterKino(links, capture, okNames = [], storage) {
  const noted = [];
  const body = sitePage({ initialLinks: links.map(([lang, url]) => ({ lang, link: shortLink(url) })) });
  const okPage = 'hlsManifestUrl":"https://cdn.example/video.m3u8"' + okNames.map((n) => `{\\&quot;name\\&quot;:\\&quot;${n}\\&quot;}`).join();
  fakeKino({ storage, other: async (url) => ({ body: url.includes("/capitulos/") ? body : url.includes("ok.ru") ? okPage : "" }) });
  kino.browser.capture = capture || (async (url) => ({ media: [{ url: url + "/v.m3u8", headers: {} }] }));
  kino.progress = { get: async () => null, set: async (p) => void noted.push(p) };
  return noted;
}

test("el audio en español va primero y cada servidor dice su idioma", async () => {
  const noted = chapterKino([["13109", "https://voe.sx/e/a"], ["38", "https://ok.ru/videoembed/1"], ["999", "https://uqload.vc/e/c"]]);
  const stream = await (await load()).resolve("uno-1x4");
  assert.equal(stream.label, "Latino · ok.ru");
  assert.deepEqual(stream.alternatives.map((a) => a.label), ["Coreano · voe.sx", "uqload.vc"]);
  assert.equal(noted.length, 1);
});

test("a igual idioma va primero la mejor calidad", async () => {
  const links = [["13109", "https://voe.sx/e/a"], ["13109", "https://uqload.vc/e/c"], ["13109", "https://ok.ru/videoembed/1"]];
  const labels = async (names, storage) => {
    chapterKino(links, undefined, names, storage);
    const stream = await (await load()).resolve("uno-1x4");
    return [stream.label, ...stream.alternatives.map((a) => a.label)].map((l) => l.replace("Coreano · ", ""));
  };
  assert.deepEqual(await labels(["sd", "hd", "full"]), ["ok.ru · 1080p", "voe.sx", "uqload.vc"]);
  assert.deepEqual(await labels(["low", "sd"]), ["voe.sx", "ok.ru · 480p", "uqload.vc"]);
  // Que uqload funcionara la ultima vez no lo pone por delante de uno con mas calidad.
  assert.deepEqual(await labels(["hd"], new Map([["server:uqload.vc", "ok"]])), ["voe.sx", "ok.ru · 720p", "uqload.vc"]);
  // Entre los de 720p va primero voe, aunque el ultimo que funciono sea otro, salvo que acabe de fallar.
  assert.deepEqual(await labels(["hd"], new Map([["server:ok.ru", "ok"]])), ["voe.sx", "ok.ru · 720p", "uqload.vc"]);
  assert.deepEqual(await labels(["hd"], new Map([["server:voe.sx", "fail"]])), ["ok.ru · 720p", "uqload.vc", "voe.sx"]);
  // Uno que acaba de fallar espera, aunque tenga 1080p.
  assert.deepEqual(await labels(["full"], new Map([["server:ok.ru", "fail"]])), ["voe.sx", "uqload.vc", "ok.ru · 1080p"]);
});

test("un titulo viejo que solo esta en 480p o 360p se reproduce igual", async () => {
  for (const [names, height] of [[["low", "sd"], 480], [["low"], 360]]) {
    chapterKino([["13109", "https://ok.ru/videoembed/1"]], undefined, names);
    assert.equal((await (await load()).resolve("uno-1x4")).label, `Coreano · ok.ru · ${height}p`);
  }
});

test("el idioma manda sobre la calidad, y no se anuncia la de otro idioma", async () => {
  chapterKino([["13109", "https://ok.ru/videoembed/1"], ["38", "https://voe.sx/e/a"]], undefined, ["full"]);
  const stream = await (await load()).resolve("uno-1x4");
  assert.deepEqual([stream.label, stream.alternatives[0].label], ["Latino · voe.sx", "Coreano · ok.ru"]);
});

test("el ref que da el reproductor del celular se guarda como el de la serie", async () => {
  const packed = (own) => "plg1:doramasia:" + btoa(JSON.stringify(own)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const noted = chapterKino([]);
  const { playerEvent } = await load();
  const watch = (ref, kind) => playerEvent({ type: "paused" }, { kind, ref, title: "Uno", positionMs: 30, durationMs: 60 });
  await watch(packed({ id: "uno", k: "episode", r: "uno-1x4", s: 1, e: 4 }), "episode");
  await watch(packed({ id: "peli", k: "movie", r: "peliculas/peli" }), "movie");
  await watch("uno-1x5", "episode");
  await watch("plg1:doramasia:roto", "episode");
  assert.deepEqual(noted.map((p) => [p.id, p.resume.ref, p.resume.episode, p.fraction]), [
    ["uno", "uno", 4, 0.5],
    ["peliculas~peli", "peliculas/peli", undefined, 0.5],
    ["uno", "uno", 5, 0.5],
  ]);
});

test("una comprobacion en segundo plano no toca Seguir viendo", async () => {
  const noted = chapterKino([["13109", "https://voe.sx/e/a"], ["13109", "https://ok.ru/videoembed/1"]], async () => { throw kinoError("not_allowed", "segundo plano"); });
  const plugin = await load();
  assert.equal((await plugin.resolve("uno-1x4")).label, "Coreano · ok.ru");
  assert.equal(noted.length, 0);
  assert.equal(typeof plugin.prepare, "function");
});

test("las categorias incluyen los generos de peliculas y se pueden abrir", async () => {
  fakeKino({ api: goodApi });
  const plugin = await load();
  const refs = (await plugin.categories()).map((c) => c.ref);
  assert.equal(new Set(refs).size, refs.length);
  assert.ok(refs.includes("peliculas:romance"));
  assert.equal((await plugin.browse("peliculas:romance")).items[0].kind, "movie");
});

// Series que se siguen: `online` es cuantos capitulos con video tiene cada una en el catalogo.
function fakeNews({ online, places = [], saved = [], storage, device = "phone", appVersion = "1.2.0", post } = {}) {
  const posted = [];
  const queries = [];
  const api = async (url, { body }) => {
    const { query } = JSON.parse(body);
    queries.push(query);
    const serie = (slug) => dorama(slug, { number_of_episodes_online: online[slug], seasons: [{ season_number: 1 }] });
    if (query.includes("paginationDorama")) return { body: JSON.stringify({ data: { list: { pageInfo: { hasNextPage: false }, items: Object.keys(online).map(serie) } } }) };
    const data = Object.fromEntries([...query.matchAll(/(t\d+): detailDorama\(filter: \{ slug: "([^"]+)"/g)].map(([, key, slug]) => [key, slug in online ? serie(slug) : null]));
    return { body: JSON.stringify({ data }) };
  };
  const fake = fakeKino({ api, storage });
  Object.assign(globalThis.kino, {
    device, appVersion,
    progress: { list: async () => places.map(([ref, episode]) => ({ id: ref, resume: { ref, season: 1, episode } })) },
    library: { saved: async () => saved.map((title) => ({ title, kind: "series", ids: {} })) },
    notifications: { post: post || (async (notice) => void posted.push(notice)) },
  });
  return { ...fake, posted, queries };
}
const runNews = async () => (await load()).job({ id: "capitulos", reason: "scheduled", lastRunMs: null, attempt: 1 });

test("avisa una sola vez de los capitulos nuevos de lo que se ve o se guarda", async () => {
  const more = { places: [["uno", 3]], saved: ["Serie dos"] };
  const { storage, posted } = fakeNews({ online: { uno: 3, dos: 5, tres: 1 }, ...more });
  await runNews();
  assert.deepEqual(posted, [], "la primera vez solo cuenta");
  const next = fakeNews({ online: { uno: 4, dos: 7, tres: 9 }, ...more, storage });
  await runNews();
  assert.deepEqual(next.posted.map((n) => [n.id, n.title, n.text]).sort(), [
    ["cap.dos", "Serie dos", "2 capítulos nuevos. Ya hay 7 para ver."],
    ["cap.uno", "Serie uno", "1 capítulo nuevo. Ya hay 4 para ver."],
  ]);
  // Un video borrado y repuesto no es un capitulo nuevo.
  for (const online of [{ uno: 4, dos: 7 }, { uno: 3, dos: 7 }, { uno: 4, dos: 7 }]) {
    const again = fakeNews({ online, ...more, storage });
    await runNews();
    assert.deepEqual(again.posted, []);
  }
});

test("no avisa de un capitulo que ya se vio, y reintenta un aviso que no salio", async () => {
  const { storage } = fakeNews({ online: { uno: 3, dos: 3 }, places: [["uno", 3], ["dos", 3]] });
  await runNews();
  fakeNews({ online: { uno: 4, dos: 4 }, places: [["uno", 4], ["dos", 3]], storage, post: async () => { throw kinoError("rate_limited", "muchos"); } });
  await runNews();
  const { posted } = fakeNews({ online: { uno: 4, dos: 4 }, places: [["uno", 4], ["dos", 3]], storage });
  await runNews();
  assert.deepEqual(posted.map((n) => n.id), ["cap.dos"]);
});

test("un favorito avisa aunque salga de emision, y deja de avisar al quitarlo", async () => {
  const { storage } = fakeNews({ online: { uno: 3 }, saved: ["Serie uno"] });
  await runNews();
  const ended = (options) => {
    const fake = fakeNews({ online: { uno: 4 }, storage: new Map(storage), ...options });
    const { fetch } = globalThis.kino;
    globalThis.kino.fetch = (url, init) => (init.body.includes("paginationDorama")
      ? { ok: true, status: 200, text: async () => '{"data":{"list":{"pageInfo":{"hasNextPage":false},"items":[]}}}' } : fetch(url, init));
    return fake;
  };
  const kept = ended({ saved: ["Serie uno"] });
  await runNews();
  assert.deepEqual(kept.posted.map((n) => n.id), ["cap.uno"]);
  const removed = ended({ saved: [] });
  await runNews();
  assert.deepEqual(removed.posted, []);
});

test("con Doramasia caida la tarea termina sin error y no pierde la cuenta", async () => {
  const places = [["uno", 3]];
  const { storage } = fakeNews({ online: { uno: 3 }, places });
  await runNews();
  const kept = storage.get("avisos");
  fakeNews({ online: {}, places, storage });
  globalThis.kino.fetch = async () => { throw kinoError("network", "caido"); };
  await runNews();
  assert.equal(storage.get("avisos"), kept);
});

test("en el celular con Kino 1.3 calla, porque avisa Kino; en la TV sigue", async () => {
  for (const [device, appVersion, asks] of [["phone", "1.3.0", false], ["phone", "2.0.1", false], ["tv", "1.3.0", true], ["phone", "1.2.9", true]]) {
    const { queries } = fakeNews({ online: { uno: 3 }, places: [["uno", 3]], device, appVersion });
    await runNews();
    assert.equal(queries.length > 0, asks, device + " " + appVersion);
  }
});

test("la revision de capitulos cabe en los limites de una tarea de Kino", async () => {
  const online = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["s" + i, 2]));
  const { requests } = fakeNews({ online, places: Object.keys(online).map((ref) => [ref, 1]), saved: ["Serie s1"] });
  await runNews();
  assert.ok(requests.length <= 10);
  assert.ok(requests.reduce((sum, r) => sum + r.timeoutMs, 0) < 20000);
});

test("al tocar un aviso se ofrece abrir la serie", async () => {
  fakeKino({ site: goodSite, api: goodApi });
  const plugin = await load();
  const serie = { ref: "uno", id: "uno", title: "Serie uno" };
  const event = { state: {}, device: "phone", caps: [] };
  const { dialog, state } = await plugin.screenEvent({ ...event, name: "open", route: { name: "main", params: {}, args: { serie } } });
  assert.equal(state.tab, "inicio");
  assert.equal(dialog.title, "Serie uno");
  const [button] = dialog.buttons;
  assert.deepEqual(await plugin.screenEvent({ ...event, name: button.event, arg: button.arg }), { go: { title: { ...serie, kind: "series" } } });
  assert.equal((await plugin.screenEvent({ ...event, name: "open", route: { name: "main", params: {}, args: {} } })).dialog, undefined);
});

// ---------- 1.7.2 ----------
// Como el sitio real: la portada no dice que "adulta" es +18; solo lo dice su ficha.
const unlabeledSite = async () => ({ body: sitePage({
  initialDoramas: [dorama("uno"), dorama("adulta")],
  initialEpisodes: ["uno", "adulta"].map((slug) => ({ slug: slug + "-1x4", name: slug + " 1x4", season_number: 1, episode_number: 4, serie_backdrop_path: "/b.jpg" })),
  initialSeasons: [{ __typename: "Season", slug: "uno-2", name: "uno 2", name_es: "Serie uno 2", season_number: 2, tmdb_id: 999, poster_path: "/p.jpg" }],
  doramas: [dorama("adulta"), dorama("uno")], list: [dorama("adulta"), dorama("uno")],
}) });
const cardsApi = async (url, init) => {
  const found = [...JSON.parse(init.body).query.matchAll(/(t\d+): detail\w+\(filter: \{ slug: "([^"]+)"/g)];
  if (!found.length) return goodApi(url, init);
  const card = (slug) => dorama(slug, { tmdb_id: slug === "uno" ? "11" : 22, labels: slug === "adulta" ? [{ slug: "18" }] : [], genres: [{ name: "History" }] });
  return { body: JSON.stringify({ data: Object.fromEntries(found.map(([, key, slug]) => [key, card(slug)])) }) };
};

test("la portada marca los +18 y da a Kino el id de TMDB de cada serie", async () => {
  const { storage } = fakeKino({ site: unlabeledSite, api: cardsApi });
  const rows = await (await load()).home();
  const items = rows.filter((row) => row.id !== "peliculas").flatMap((row) => row.items);
  for (const i of items) assert.deepEqual([i.ids.tmdb, i.adult], i.id === "adulta" ? [22, true] : [11, undefined], i.id);
  assert.match(storage.get("portada2"), /"adult":true/);
  fakeKino({ site: unlabeledSite, api: cardsApi });
  assert.deepEqual((await (await load()).widget()).items.map((i) => i.ref), ["uno"]);
});

test("si no se pueden leer las fichas la portada sale, pero no se guarda", async () => {
  const api = async (url, init) => { if (init.body.includes("detail")) throw kinoError("network", "caido"); return goodApi(url, init); };
  const { storage } = fakeKino({ site: unlabeledSite, api });
  assert.ok((await (await load()).home()).length);
  assert.equal(storage.has("portada2"), false);
});

test("las pantallas propias solo muestran los +18 con el codigo desbloqueado", async () => {
  for (const device of [{ device: "tv", caps: ["immersive", "focusDetails"] }, { device: "phone", caps: ["immersive"] }, { device: "phone", caps: [] }]) {
    fakeKino({ site: unlabeledSite, api: cardsApi });
    const plugin = await load();
    const opened = await plugin.screenEvent({ name: "open", state: {}, ...device });
    assert.doesNotMatch(JSON.stringify(opened), /adulta/);
    const draw = async (adultsUnlocked) => JSON.stringify(await plugin.screen({ state: opened.state, ...device, adultsUnlocked }));
    for (const locked of [undefined, false]) assert.doesNotMatch(await draw(locked), /adulta/);
    const open = await draw(true);
    assert.match(open, /adulta/);
    assert.match(open, /"adult":true/);
  }
  const plugin = await load();
  for (const id of ["capitulos", "top", "portada"]) assert.doesNotMatch(JSON.stringify(await plugin.homeSection({ id, tab: "doramas" })), /adulta/);
  assert.equal((await plugin.section({ tab: "inicio" })).hero.title, "Serie uno");
});

test("la portada, sus peliculas y sus fichas caben en los limites de Kino", async () => {
  for (const [call, limit] of [[(p) => p.home(), 20000], [(p) => p.homeSection({ id: "top", tab: "doramas" }), 8000]]) {
    const { requests } = fakeKino({ site: unlabeledSite, api: cardsApi });
    await call(await load());
    const longest = (list) => Math.max(...list.map((r) => r.timeoutMs));
    // La primera consulta a la API va a la vez que la portada; las fichas, despues.
    assert.ok(longest(requests.slice(0, 2)) + longest(requests.slice(2)) < limit);
  }
});

test("no avisa en la campanita de una serie +18", async () => {
  const more = { places: [["uno", 1]] };
  const { storage } = fakeNews({ online: { uno: 3 }, ...more });
  await runNews();
  const { posted } = fakeNews({ online: { uno: 5 }, ...more, storage });
  const plain = kino.fetch;
  kino.fetch = async (...args) => {
    const r = await plain(...args);
    const body = (await r.text()).replaceAll('"number_of_episodes_online"', '"labels":[{"slug":"18"}],"number_of_episodes_online"');
    return { ...r, text: async () => body };
  };
  await runNews();
  assert.deepEqual(posted, []);
});

// La API cuenta cada titulo de una consulta, no cada peticion, y rechaza a partir de 150 por minuto.
const meteredApi = (limit) => {
  const meter = { used: 0 };
  meter.api = async (url, init) => {
    meter.used += JSON.parse(init.body).query.match(/ t\d+: /g)?.length || 1;
    if (meter.used > limit) return { body: JSON.stringify({ errors: [{ message: "ThrottlerException: Too Many Requests" }], data: null }) };
    return cardsApi(url, init);
  };
  return meter;
};
const bigSite = async () => ({ body: sitePage({ initialDoramas: Array.from({ length: 60 }, (_, i) => dorama("serie-" + i)) }) });

test("la portada guardada ahorra las fichas ya leidas, tambien en un motor nuevo", async () => {
  const withText = (meter) => async (url, init) => {
    const { body } = await meter.api(url, init);
    return { body: body.replaceAll('"__typename":"Dorama"', '"__typename":"Dorama","overview":"Sinopsis"') };
  };
  const first = meteredApi(150);
  const { storage } = fakeKino({ site: bigSite, api: withText(first) });
  const plugin = await load();
  await plugin.home();
  assert.ok(first.used <= 62, "gasto " + first.used);
  age(storage, 11 * MINUTE);
  const later = meteredApi(150);
  fakeKino({ site: bigSite, api: withText(later), storage });
  const fresh = await load();
  const device = { device: "phone", caps: ["immersive"] };
  const { state } = await fresh.screenEvent({ name: "open", state: {}, ...device });
  await fresh.screen({ state, ...device });
  assert.ok(later.used <= 2, "gasto " + later.used);
});

test("tras un rechazo por exceso de consultas la portada no insiste durante un minuto", async () => {
  const meter = meteredApi(20);
  const { requests } = fakeKino({ site: bigSite, api: meter.api });
  const plugin = await load();
  assert.ok((await plugin.home()).length);
  const before = [requests.length, meter.used];
  await plugin.home();
  await plugin.homeSection({ id: "emision", tab: "inicio" });
  await plugin.widget();
  assert.deepEqual([requests.length, meter.used], before);
});

// ---------- 1.8.0 ----------
// Jueves 31 de diciembre de 2026, a mediodia del aparato.
const freeze = (t, day = 31) => t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, day, 12) });
const airing = (slug, days, more, season) => dorama(slug, { _id: "id-" + slug, number_of_episodes: 12, first_air_date: "2026-12-10", seasons: [{ season_number: 1, status: "EN_EMISION", emision: true, pause: false, emision_days: days, ...season }], ...more });
const WEEKLY = [
  airing("jueves", ["Jueves"]), airing("viernes", ["Viernes"]), airing("finde", ["Sábado", "Domingo"]), airing("diaria", ["A Diario"]), airing("libre", []),
  airing("adulta", ["Jueves"], { labels: [{ slug: "18" }] }),
  airing("completa", ["Jueves"], { number_of_episodes_online: 12 }), airing("pausada", ["Jueves"], {}, { pause: true }),
  airing("abandonada", ["Jueves"], { first_air_date: "2026-05-01" }), airing("nunca", ["Jueves"], { first_air_date: "2026-11-01", number_of_episodes_online: 0 }),
  airing("veterana", ["Jueves"], { first_air_date: "2020-01-01", seasons: [{ season_number: 1, emision: false }, { season_number: 2, emision: true, emision_days: ["Jueves"] }] }),
  airing("estreno", ["Jueves"], { first_air_date: "2027-01-07", number_of_episodes_online: 0 }),
];
// `dates`: fechas de los capitulos pendientes de cada serie, tras los tres ya subidos. `chapters`: su lista entera, si hace falta otra.
function fakeWeek({ dates = {}, chapters = {}, weekly = WEEKLY, saved = [], places = [], storage, appVersion = "1.3.0" } = {}) {
  const posted = [];
  const cleared = [];
  const fake = fakeKino({
    storage,
    api: async (url, { body }) => {
      const { query } = JSON.parse(body);
      if (query.includes("paginationDorama")) return { body: JSON.stringify({ data: { list: { pageInfo: { hasNextPage: false }, items: weekly } } }) };
      const found = [...query.matchAll(/([ta]\d+): paginationEpisode\([^{]*filter: \{ serie_id: "id-([^"]+)"(?:, season_number: (\d+))?/g)];
      const chapter = (season, number, date, count_links) => ({ season_number: season, episode_number: number, air_date: String(Date.parse(date)), count_links });
      const listOf = (slug) => chapters[slug]?.map((c) => chapter(...c)) || [1, 2, 3].map((n) => chapter(1, n, "2026-12-10", 8)).concat((dates[slug] || []).map((date, i) => chapter(1, i + 4, date, null)));
      return { body: JSON.stringify({ data: Object.fromEntries(found.map(([, key, slug, season]) => [key, { pageInfo: { hasNextPage: false }, items: listOf(slug).filter((e) => !season || e.season_number === Number(season)) }])) }) };
    },
  });
  Object.assign(globalThis.kino, {
    device: "phone", appVersion,
    progress: { list: async () => places.map((ref) => ({ id: ref, resume: { ref, season: 1, episode: 3 } })) },
    library: { saved: async () => saved.map((title) => ({ title, kind: "series", ids: {} })), watched: async () => [] },
    notifications: { post: async (n) => void posted.push(n), clear: async (id) => void cleared.push(id) },
  });
  return { ...fake, posted, cleared };
}
const runToday = async () => (await load()).job({ id: "hoy", reason: "scheduled", lastRunMs: null, attempt: 1 });
const slugs = (rows) => Object.fromEntries(rows.map((row) => [row.title, row.items.map((i) => i.id)]));

test("el calendario empieza hoy y deja fuera lo que ya no se espera", async (t) => {
  freeze(t);
  const { requests } = fakeWeek();
  const { rows, tab } = await (await load()).section({ tab: "calendario" });
  assert.equal(tab, "calendario");
  assert.deepEqual(slugs(rows), {
    "Hoy, jueves": ["jueves", "adulta", "veterana"], "Mañana, viernes": ["viernes"], "Sábado": ["finde"], "Domingo": ["finde"],
    "A diario": ["diaria"], "Sin día fijo": ["libre"],
  });
  assert.ok(requests.length <= 2);
});

test("la pantalla enseña el dia elegido, sin +18, y al pasar la medianoche cambia de hoy", async (t) => {
  freeze(t);
  for (const device of [{ device: "tv", caps: ["immersive", "focusDetails"] }, { device: "phone", caps: ["immersive"] }, { device: "phone", caps: [] }]) {
    t.mock.timers.setTime(new Date(2026, 11, 31, 12).getTime());
    fakeWeek();
    const plugin = await load();
    const { state } = await plugin.screenEvent({ name: "tab", arg: "calendario", state: {}, ...device });
    // En la TV cada dia lleva ademas los datos de su primera serie, que no es lo que se lista.
    const draw = async (more) => JSON.stringify(await plugin.screen({ state: { ...state, ...more }, ...device }), (key, value) => (key === "focusData" ? undefined : value));
    const today = await draw();
    for (const name of ["Serie jueves", "Serie diaria", "Serie libre"]) assert.ok(today.includes(name), name);
    assert.doesNotMatch(today, /Serie (viernes|adulta|finde)/);
    const chosen = await plugin.screenEvent({ name: "dia", arg: "6", state, ...device });
    assert.match(await draw(chosen.state), /Serie finde/);
    assert.match(await draw({ day: 1 }), /No hay capítulos previstos para el lunes/);
    t.mock.timers.setTime(new Date(2027, 0, 1, 0, 5).getTime());
    assert.match(await draw(), /Serie viernes/);
  }
});

test("avisa una vez al dia de lo que toca, y retira el aviso al dia siguiente", async (t) => {
  freeze(t);
  const follow = { saved: ["Serie jueves", "Serie viernes", "Serie diaria", "Serie adulta"], places: ["veterana"] };
  const { storage, posted } = fakeWeek(follow);
  await runToday();
  await runToday();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].title, "Hoy tocan capítulos de 2 de tus series");
  assert.equal(posted[0].text, "Previstos para el jueves 31: Serie jueves, Serie veterana");
  t.mock.timers.setTime(new Date(2027, 0, 2, 9).getTime());
  const next = fakeWeek({ ...follow, storage });
  await runToday();
  assert.deepEqual([next.cleared, next.posted], [["hoy"], []]);
});

test("el aviso de hoy mira las fechas de los capitulos pendientes", async (t) => {
  freeze(t);
  for (const [dates, told] of [[["2026-12-31"], 1], [["2027-01-01"], 1], [["2026-12-24"], 1], [[], 1], [["2027-01-07"], 0], [["2026-11-25", "2026-12-30"], 0]]) {
    const { posted } = fakeWeek({ saved: ["Serie jueves"], dates: { jueves: dates } });
    await runToday();
    assert.equal(posted.length, told, dates.join());
    if (told) assert.equal(posted[0].title, "Hoy toca capítulo de Serie jueves");
  }
});

test("un capitulo ya subido que el sitio no conto no retrasa el aviso de hoy", async (t) => {
  freeze(t);
  const old = "2026-11-25";
  const [today, later] = ["2026-12-31", "2027-01-07"];
  const two = { seasons: [{ season_number: 1, emision: false }, { season_number: 2, emision: true, emision_days: ["Jueves"] }] };
  const cases = [
    ["una temporada", {}, 3, [[1, 1, old, null], [1, 2, old, null], [1, 3, old, 8], [1, 4, today, null]], 1],
    ["una temporada, el siguiente es la otra semana", {}, 3, [[1, 1, old, null], [1, 2, old, null], [1, 3, old, 8], [1, 4, later, null]], 0],
    ["la segunda temporada", two, 4, [[1, 1, old, 8], [1, 2, old, 8], [2, 1, old, null], [2, 2, old, 8], [2, 3, today, null]], 1],
    ["la primera, entera sin contar", two, 3, [[1, 1, old, null], [1, 2, old, null], [2, 1, old, 8], [2, 2, later, null]], 0],
    ["parada de verdad", {}, 1, [[1, 1, old, 8], [1, 2, old, null], [1, 3, today, null]], 0],
  ];
  for (const [name, more, online, list, told] of cases) {
    const { posted } = fakeWeek({ saved: ["Serie x"], weekly: [airing("x", ["Jueves"], { number_of_episodes_online: online, ...more })], chapters: { x: list } });
    await runToday();
    assert.equal(posted.length, told, name);
  }
});

test("el aviso de hoy cabe en una tarea y abre el calendario", async (t) => {
  freeze(t);
  const { requests, posted } = fakeWeek({ saved: ["Serie jueves"] });
  await runToday();
  assert.ok(requests.length <= 10 && requests.reduce((sum, r) => sum + r.timeoutMs, 0) < 20000);
  const answer = await (await load()).screenEvent({ name: "open", state: {}, device: "phone", caps: ["immersive"], route: { name: "main", params: {}, args: posted[0].go.screen.args } });
  assert.equal(answer.state.tab, "calendario");
});

// ---------- filtros y calendario nuevo ----------
const PHONE = { device: "phone", caps: ["immersive", "lifecycle"], insets: { top: 32 } };
const TV = { device: "tv", caps: ["immersive", "focusDetails", "lifecycle"] };
function nodesOf(tree, found = []) {
  if (Array.isArray(tree)) tree.forEach((n) => nodesOf(n, found));
  else if (tree && typeof tree === "object") {
    if (tree.type) found.push(tree);
    for (const key of ["body", "children", "fallback"]) nodesOf(tree[key], found);
  }
  return found;
}
const textsOf = (tree) => nodesOf(tree).filter((n) => n.type === "Text").map((n) => n.text);
const byKey = (tree, key) => nodesOf(tree).find((n) => n.key === key);
const depthOf = (n) => 1 + Math.max(0, ...[n.body, ...(n.children || [])].filter(Boolean).map(depthOf));
// Catalogo de mentira: `total` titulos, los `adults` ultimos +18. Apunta las variables de cada lista.
function fakeCatalog({ total = 3, adults = 0, down, storage } = {}) {
  const asked = [];
  const catalog = { total, adults, down, asked };
  const api = async (url, { body }) => {
    const { query, variables } = JSON.parse(body);
    if (/ n0: /.test(query)) return { body: JSON.stringify({ data: Object.fromEntries([...query.matchAll(/ ([na]\d+): /g)].map(([, key]) => [key, { count: key[0] === "n" ? 50 : 8 }])) }) };
    const allOf = (movies) => Array.from({ length: catalog.total }, (_, i) => ({ ...(movies ? movie : dorama)("t" + i), overview: "Sinopsis", labels: i >= catalog.total - catalog.adults ? [{ slug: "18" }] : null }));
    // Las filas de una pestaña llegan juntas: l0, l1...
    const rows = [...query.matchAll(/ (l(\d+)): (\w+)\(page: 1, limit: (\d+), sort: (\w+)/g)];
    if (rows.length) {
      catalog.trips = (catalog.trips || 0) + 1;
      if (catalog.broken) return { status: 503, body: "" };
      return { body: JSON.stringify({ data: Object.fromEntries(rows.map(([, key, n, list, limit, sort]) => {
        const movies = list === "paginationMovie";
        asked.push({ page: 1, limit: Number(limit), filter: variables["f" + n], sort, movies });
        return [key, catalog.missing === Number(n) ? null : { items: allOf(movies).slice(0, Number(limit)) }];
      })) }) };
    }
    asked.push({ ...variables, sort: /sort: (\w+)/.exec(query)?.[1], movies: query.includes("paginationMovie") });
    if (catalog.down && variables.adult) return { body: JSON.stringify({ errors: [{ message: "Too Many Requests" }], data: null }) };
    const all = allOf(query.includes("paginationMovie"));
    const from = (variables.page - 1) * variables.limit;
    const list = { count: all.length, pageInfo: { hasNextPage: from + variables.limit < all.length }, items: all.slice(from, from + variables.limit) };
    return { body: JSON.stringify({ data: { list, adults: { count: catalog.adults } } }) };
  };
  return Object.assign(catalog, fakeKino({ api, storage }));
}
// Una pantalla abierta: `press` manda un evento y aplica el estado como Kino.
async function openTab(tab, device, plugin) {
  plugin ||= await load();
  const app = { state: {}, plugin };
  app.press = async (name, arg, more) => {
    // El temporizador solo trabaja si la persona lleva un momento sin pulsar.
    const { now } = Date;
    if (name === "adelantar") Date.now = () => now() + 3000;
    const answer = await plugin.screenEvent({ name, arg, state: app.state, ...device, ...more }).finally(() => { Date.now = now; });
    app.state = Object.fromEntries(Object.entries({ ...app.state, ...answer?.state }).filter(([, v]) => v !== null));
    return answer;
  };
  app.draw = (more) => plugin.screen({ state: app.state, ...device, ...more });
  await app.press("tab", tab);
  return app;
}
const refOfLast = ({ asked }) => asked.at(-1).filter;

test("un genero rapido se aplica, otro lo sustituye y el mismo lo quita", async () => {
  for (const device of [PHONE, TV]) {
    const catalog = fakeCatalog();
    const app = await openTab("peliculas", device);
    assert.ok(byKey(await app.draw(), "peliculas-top"));
    await app.press("genero", "romance");
    assert.deepEqual(refOfLast(catalog), { commingSoon: false, genreSlugs: ["romance"] });
    assert.equal(catalog.asked.at(-1).sort, "POPULARITY_DESC");
    const tree = await app.draw();
    assert.equal(byKey(tree, "genero-romance").background, "primary");
    assert.ok(textsOf(tree).includes("3 películas"));
    assert.equal(textsOf(tree).filter((text) => text === "Romance").length, device === TV ? 1 : 2);
    assert.equal(tree.onBack, "atras");
    await app.press("genero", "comedia");
    assert.deepEqual(app.state.filter.picks, [["g", "comedia"]]);
    // Sin foco pedido, en la TV va al primer resultado.
    if (device === TV) assert.equal(nodesOf(await app.draw()).find((n) => n.autofocus).key, "peliculas-resultado-t0");
    await app.press("genero", "comedia");
    assert.equal(app.state.filter, undefined);
    assert.equal((await app.draw()).onBack, undefined);
  }
});

test("los filtros se combinan, y pais y año admiten uno solo", async () => {
  const catalog = fakeCatalog();
  const app = await openTab("doramas", PHONE);
  for (const pick of ["g:romance", "c:japon", "g:comedia", "c:corea", "y:2024"]) await app.press("elegir", pick);
  assert.deepEqual(refOfLast(catalog), { commingSoon: false, genreSlugs: ["comedia", "romance"], country: "corea", year: "2024", isTVShow: false });
  await app.press("orden", "RATING_DESC");
  assert.equal(catalog.asked.at(-1).sort, "RATING_DESC");
  const tree = await app.draw();
  assert.deepEqual(nodesOf(tree).map((n) => n.key).filter((k) => k?.startsWith("quitar-")), ["quitar-g-romance", "quitar-g-comedia", "quitar-c-corea", "quitar-y-2024"]);
  const before = catalog.asked.length;
  await app.press("quitar", "y:2024");
  await app.press("elegir", "y:2024");
  assert.equal(catalog.asked.length, before + 1, "la combinacion ya vista no se pide otra vez");
  await app.press("atras");
  assert.equal(app.state.filter, undefined);
});

test("sin coincidencias se ofrece quitar lo ultimo elegido", async () => {
  const catalog = fakeCatalog();
  const app = await openTab("peliculas", PHONE);
  await app.press("elegir", "g:terror");
  catalog.total = 0;
  await app.press("elegir", "c:indonesia");
  const tree = await app.draw();
  assert.equal(nodesOf(tree).find((n) => n.type === "emptyState").title, "No hay películas con estos filtros");
  await app.press("panel");
  const button = byKey(await app.draw(), "ver");
  assert.deepEqual([button.labelText, button.onPressed], ["Quitar «Indonesia»", { event: "quitar", arg: "" }]);
  await app.press("quitar", "");
  assert.deepEqual(app.state.filter.picks, [["g", "terror"]]);
});

test("los +18 no salen ni se cuentan con el codigo bloqueado", async () => {
  fakeCatalog({ total: 60, adults: 5 });
  const app = await openTab("peliculas", PHONE);
  await app.press("panel");
  const tile = async (more) => textsOf(byKey(await app.draw(more), "elegir-g-drama"));
  assert.deepEqual(await tile(), ["Drama", "42 películas"]);
  assert.deepEqual(await tile({ adultsUnlocked: true }), ["Drama", "50 películas"]);
  await app.press("elegir", "g:drama");
  assert.deepEqual(await tile(), ["Drama"]);
  assert.equal(byKey(await app.draw(), "ver").labelText, "Ver 55 películas");
  await app.press("ver");
  await app.press("mas");
  const locked = await app.draw();
  assert.ok(textsOf(locked).includes("55 películas"));
  assert.equal(byKey(locked, "ver-mas"), undefined);
  assert.ok(textsOf(await app.draw({ adultsUnlocked: true })).includes("60 películas"));
  // Si todo lo que coincide es +18, para la persona no hay nada.
  fakeCatalog({ total: 2, adults: 2 });
  const other = await openTab("peliculas", TV);
  await other.press("genero", "romance");
  assert.ok(nodesOf(await other.draw()).some((n) => n.type === "emptyState"));
});

test("el Top 10 trae diez aunque haya +18 entre los primeros", async () => {
  const api = async (url, init) => {
    const { query } = JSON.parse(init.body);
    const data = Object.fromEntries([...query.matchAll(/ (l\d+): (\w+)\(page: 1, limit: (\d+)/g)].map(([, key, list, limit]) => [key, {
      items: Array.from({ length: Number(limit) }, (_, i) => ({ ...(list === "paginationMovie" ? movie : dorama)("p" + i), overview: "x", labels: i < 4 ? [{ slug: "18" }] : [] })),
    }]));
    return { body: JSON.stringify({ data }) };
  };
  for (const tab of ["peliculas", "doramas", "variedades"]) {
    fakeKino({ api });
    const app = await openTab(tab, TV);
    const row = byKey(await app.draw(), tab + "-top");
    assert.equal(row.children[0].children.length, 10);
    assert.ok(textsOf(await app.draw()).includes("Top 10 más populares"));
  }
});

test("cada seccion ofrece sus opciones y los años parten del actual", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2027, 0, 1, 12) });
  const expected = { peliculas: ["2020-27", "2010-19", "2000-09", "Antes"], doramas: ["2020-27", "2010-19", "2000-09", "Antes"], variedades: ["2020-27", "2015-19"] };
  for (const [tab, decades] of Object.entries(expected)) {
    fakeCatalog();
    const app = await openTab(tab, TV);
    await app.press("panel");
    const tree = await app.draw();
    assert.match(nodesOf(tree).find((n) => n.autofocus).key, /^elegir-g-/);
    const keys = nodesOf(tree).map((n) => n.key).filter(Boolean);
    assert.equal(new Set(keys).size, keys.length);
    assert.deepEqual(keys.filter((k) => k.startsWith("decada-")).map((k) => textsOf(byKey(tree, k))[0]), decades);
    assert.equal(keys.find((k) => k.startsWith("elegir-y-")), "elegir-y-2027");
    assert.equal(keys.includes("elegir-g-terror"), tab !== "variedades");
    assert.equal(keys.includes("elegir-c-indonesia"), tab !== "variedades");
    // Toda opcion de genero tiene nombre y la API la conoce.
    for (const key of keys.filter((k) => k.startsWith("elegir-g-"))) {
      const slug = key.slice("elegir-g-".length);
      assert.notEqual(textsOf(byKey(tree, key))[0], slug);
      await app.plugin.browse(`${tab}:${slug}`);
    }
    await app.press("decada", "1");
    assert.ok(byKey(await app.draw(), "elegir-y-2019"));
    assert.deepEqual(await app.press("atras"), { state: { opened: null, panel: null } });
    assert.equal(nodesOf(await app.draw()).find((n) => n.autofocus).key, "filtrar");
  }
});

test("si la API rechaza un filtro se conserva lo elegido y no se insiste", async () => {
  for (const device of [PHONE, TV]) {
    const catalog = fakeCatalog();
    const app = await openTab("peliculas", device);
    catalog.down = true;
    const answer = await app.press("elegir", "g:drama");
    assert.match(answer.toast, /demasiadas consultas/);
    assert.deepEqual(app.state.filter.picks, [["g", "drama"]]);
    const asked = catalog.asked.length;
    const tree = await app.draw();
    await app.draw();
    assert.equal(catalog.asked.length, asked);
    assert.ok(nodesOf(tree).some((n) => n.type === "errorState"));
    await app.press("panel");
    assert.equal(byKey(await app.draw(), "ver").labelText, "Ver películas");
    await app.press("ver");
    catalog.down = false;
    await app.press("retry");
    assert.ok(textsOf(await app.draw()).includes("3 películas"));
  }
});

test("con el motor de Kino reiniciado los filtros se cargan desde el estado", async () => {
  fakeCatalog();
  const app = await openTab("doramas", TV);
  await app.press("genero", "romance");
  const fresh = await load();
  assert.ok(textsOf(await fresh.screen({ state: app.state, ...TV })).includes("3 doramas"));
  // Un estado que no se entiende no rompe la pantalla.
  assert.ok((await fresh.screen({ state: { tab: "doramas", filter: { picks: [["g", "inventado"]] } }, ...TV })).type);
});

test("la lista de Kino abre con los mismos filtros", async () => {
  const catalog = fakeCatalog({ total: 200 });
  const app = await openTab("peliculas", PHONE);
  await app.press("elegir", "g:romance");
  await app.press("elegir", "c:corea");
  assert.deepEqual(byKey(await app.draw(), "ver-mas").onPressed, { event: "mas" });
  await app.press("mas");
  const { ref, title } = byKey(await app.draw(), "ver-mas").onPressed.go.browse;
  assert.equal(title, "Películas · Romance · Corea");
  const list = await app.plugin.browse(ref, "3");
  assert.equal(list.next, "4");
  assert.deepEqual([refOfLast(catalog), catalog.asked.at(-1).sort], [{ commingSoon: false, genreSlugs: ["romance"], country: "corea" }, "POPULARITY_DESC"]);
  for (const bad of ["peliculas:inventado", "peliculas:::20x4", "peliculas::marte", "peliculas::::DROP", "otra"]) await assert.rejects(app.plugin.browse(bad), { code: "not_found" });
});

test("ninguna pantalla nueva pasa de los limites de Kino", async (t) => {
  freeze(t);
  for (const device of [PHONE, TV]) {
    fakeCatalog({ total: 200 });
    const app = await openTab("peliculas", device);
    const check = async (what) => {
      const tree = await app.draw();
      const all = nodesOf(tree);
      assert.ok(all.length <= 600, `${device.device} ${what}: ${all.length} nodos`);
      assert.ok(depthOf(tree) <= 10, `${what}: profundidad ${depthOf(tree)}`);
      const keys = all.map((n) => n.key).filter(Boolean);
      assert.equal(new Set(keys).size, keys.length, what + ": claves repetidas");
    };
    await check("entrada");
    await app.press("genero", "romance");
    await app.press("mas");
    await app.press("elegir", "c:corea");
    await app.press("mas");
    await check("resultados");
    await app.press("panel");
    await check("panel");
    const many = Array.from({ length: 90 }, (_, i) => airing("s" + i, i < 30 ? ["Jueves"] : i < 60 ? ["A Diario"] : [], { overview: "x" }));
    const catalog = WEEKLY.splice(0, WEEKLY.length, ...many);
    try {
      for (const list of [false, true]) {
        fakeWeek({ storage: new Map([["calendario", JSON.stringify({ list })]]) });
        Object.assign(app, await openTab("calendario", device));
        await check("calendario " + list);
      }
    } finally {
      WEEKLY.splice(0, WEEKLY.length, ...catalog);
    }
  }
});

test("el calendario pone primero lo que se sigue y guarda los ajustes", async (t) => {
  freeze(t);
  for (const device of [PHONE, TV]) {
    const { storage } = fakeWeek({ saved: ["Serie veterana", "Serie finde"] });
    const app = await openTab("calendario", device);
    const tree = await app.draw();
    const titles = textsOf(tree);
    assert.ok(titles.indexOf("Tuyas, hoy") < titles.indexOf("También hoy"));
    assert.ok(byKey(tree, "calendario-mias-veterana"));
    assert.ok(byKey(tree, "calendario-otras-jueves"));
    assert.match(JSON.stringify(tree), /La sigues · Sale los jueves · 3 de 12 ep\./);
    await app.press("ajuste", "mine", { value: true });
    await app.press("dia", "5");
    const mine = textsOf(await app.draw());
    assert.ok(mine.includes("Nada tuyo el viernes"));
    assert.ok(!mine.includes("Serie viernes"));
    // Lo guardado vale al volver a abrir.
    fakeWeek({ saved: ["Serie finde"], storage });
    const again = await openTab("calendario", device);
    assert.ok(textsOf(await again.draw()).includes("Nada tuyo hoy"));
    const back = await again.press("ajuste", "mine:0");
    assert.equal(back.state.inputs["ajuste-mine"], false);
    assert.ok(textsOf(await again.draw()).includes("Serie jueves"));
    await again.press("ajuste", "daily", { value: false });
    assert.ok(!textsOf(await again.draw()).includes("A diario"));
  }
});

test("la vista de lista dice los dias, y sin permisos el calendario sale igual", async (t) => {
  freeze(t);
  fakeWeek({ storage: new Map([["calendario", '{"list":true}']]) });
  delete kino.library;
  delete kino.progress;
  const app = await openTab("calendario", PHONE);
  await app.press("dia", "6");
  const line = byKey(await app.draw(), "calendario-otras-finde");
  assert.deepEqual(textsOf(line), ["Serie finde", "3 de 12 ep.", "L  M  X  J  V", "S", "D"]);
});

// ---------- rapidez de las pestañas ----------
test("una pestaña pide todas sus filas en una sola peticion, y una fila sin datos no tumba a las demas", async () => {
  const catalog = fakeCatalog({ total: 30 });
  catalog.missing = 2;
  const app = await openTab("doramas", TV);
  const tree = await app.draw();
  assert.equal(catalog.trips, 1);
  assert.equal(catalog.asked.length, 9);
  assert.ok(byKey(tree, "doramas-top") && byKey(tree, "doramas-doramas"));
  assert.ok(!byKey(tree, "doramas-emision"));
});

test("al pulsar una pestaña cambia la raya al momento, y la barra de carga solo sale si no esta lista", async () => {
  for (const device of [PHONE, TV]) {
    fakeCatalog({ total: 30 });
    const app = await openTab("peliculas", device);
    const tree = await app.draw();
    assert.deepEqual(byKey(tree, "ir-doramas").onTap, { event: "tab", arg: "doramas", ui: [{ hide: "raya-peliculas" }, { show: "raya-doramas" }, { show: "cargando" }] });
    assert.equal(byKey(tree, "ir-peliculas").onTap.ui, undefined);
    assert.equal(byKey(tree, "raya-peliculas").hidden, false);
    assert.equal(byKey(tree, "raya-doramas").hidden, true);
    assert.equal(byKey(tree, "cargando").hidden, true);
    // Kino recuerda que se mostro: la respuesta la quita.
    assert.deepEqual((await app.press("tab", "doramas")).ui, [{ hide: "cargando" }]);
  }
  const catalog = fakeCatalog();
  const app = await openTab("doramas", TV);
  catalog.broken = true;
  const failed = await app.press("tab", "peliculas");
  assert.ok(failed.state.failed);
  assert.deepEqual(failed.ui, [{ hide: "cargando" }]);
});

test("la TV adelanta las demas pestañas de una en una y despues para", async () => {
  const catalog = fakeCatalog({ total: 30 });
  const app = await openTab("doramas", TV);
  let ticks = 0;
  while ((await app.draw()).every && ticks < 20) {
    const before = catalog.trips;
    await app.press("adelantar");
    assert.ok(catalog.trips - before <= 1);
    ticks++;
  }
  assert.ok(ticks >= 2 && ticks < 20, ticks + " avisos");
  const before = catalog.trips;
  for (const tab of ["peliculas", "variedades"]) await app.press("tab", tab);
  assert.equal(catalog.trips, before);
  // Con todo listo no hay barra de carga que pueda dar un destello.
  const tree = await app.draw();
  for (const id of ["inicio", "doramas", "peliculas"]) assert.ok(!JSON.stringify(byKey(tree, "ir-" + id).onTap).includes("cargando"), id);
});

test("el celular tambien adelanta las demas pestañas", async () => {
  const catalog = fakeCatalog({ total: 30 });
  const app = await openTab("doramas", PHONE);
  for (let i = 0; (await app.draw()).every && i < 20; i++) await app.press("adelantar");
  const before = catalog.trips;
  await app.press("tab", "peliculas");
  assert.ok(byKey(await app.draw(), "peliculas-top"));
  assert.equal(catalog.trips, before);
});

test("al volver a entrar se ve la copia vieja sin esperar a la red, y despues se pone al dia", async () => {
  for (const device of [PHONE, TV]) {
    const storage = new Map();
    fakeCatalog({ total: 30, storage });
    await openTab("doramas", device);
    const kept = JSON.parse(storage.get("pestana:doramas"));
    storage.set("pestana:doramas", JSON.stringify({ ...kept, at: kept.at - 60 * MINUTE }));
    const catalog = fakeCatalog({ total: 2, storage });
    const app = await openTab("doramas", device);
    const old = await app.draw();
    assert.equal(catalog.requests.length, 0);
    assert.ok(byKey(old, "doramas-top-t5"));
    for (let i = 0; (await app.draw()).every && i < 20; i++) await app.press("adelantar");
    const fresh = await app.draw();
    assert.ok(byKey(fresh, "doramas-top-t1") && !byKey(fresh, "doramas-top-t5"));
  }
});

test("el Inicio guardado se abre sin red aunque sea viejo, y sin el sitio se sigue viendo", async (t) => {
  freeze(t);
  const { storage } = fakeKino({ site: goodSite, api: goodApi });
  await (await load()).home();
  age(storage, 24 * 60 * MINUTE);
  const { requests } = fakeKino({ storage });
  const plugin = await load();
  const { state } = await plugin.screenEvent({ name: "open", state: {}, ...PHONE });
  assert.ok(byKey(await plugin.screen({ state, ...PHONE }), "inicio-doramas"));
  assert.equal(requests.length, 0);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(3000);
    await plugin.screenEvent({ name: "adelantar", state, ...PHONE });
  }
  assert.ok(byKey(await plugin.screen({ state, ...PHONE }), "inicio-doramas"));
});

test("el `show` que Kino manda al abrir no dibuja otra vez; el de volver, si", async (t) => {
  freeze(t);
  fakeKino({ site: goodSite, api: goodApi });
  const plugin = await load();
  const { state } = await plugin.screenEvent({ name: "open", state: {}, ...TV });
  assert.equal(await plugin.screenEvent({ name: "show", state, ...TV }), null);
  t.mock.timers.tick(5000);
  assert.ok((await plugin.screenEvent({ name: "show", state, ...TV })).state.shown);
});

test("con una copia de hoy la portada de Kino no apura el tiempo", async () => {
  const { storage } = fakeKino({ site: goodSite, api: goodApi });
  await (await load()).home();
  age(storage, 60 * MINUTE);
  const { requests } = fakeKino({ storage });
  assert.ok((await (await load()).home()).length);
  assert.ok(requests.every((r) => r.timeoutMs <= 4500));
});

test("adelantar espera a que la persona deje de pulsar, para no retener la siguiente pulsacion", async (t) => {
  freeze(t);
  const { requests } = fakeCatalog({ total: 30 });
  const plugin = await load();
  const { state } = await plugin.screenEvent({ name: "tab", arg: "doramas", state: {}, ...TV });
  const before = requests.length;
  t.mock.timers.tick(2000);
  assert.equal(await plugin.screenEvent({ name: "adelantar", state, ...TV }), null);
  assert.equal(requests.length, before);
  t.mock.timers.tick(1000);
  await plugin.screenEvent({ name: "adelantar", state, ...TV });
  assert.ok(requests.length > before);
});

test("si adelantar falla no se insiste, y la pestaña se pide al pulsarla", async () => {
  const catalog = fakeCatalog({ total: 30 });
  const app = await openTab("doramas", TV);
  catalog.broken = true;
  for (let i = 0; i < 4; i++) await app.press("adelantar");
  assert.equal((await app.draw()).every, undefined);
  const before = catalog.trips;
  await app.press("adelantar");
  assert.equal(catalog.trips, before);
  catalog.broken = false;
  await app.press("tab", "peliculas");
  assert.ok(byKey(await app.draw(), "peliculas-top"));
});

// `seasons`: por temporada, los `count_links` de sus capitulos. `linked`: capitulos sin contar que si tienen video.
function fakeChapters({ online, seasons, linked = [], linksFail, storage }) {
  const asked = [];
  const api = async (url, { body }) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes("detailDorama")) {
      return { body: JSON.stringify({ data: { serie: dorama("serie", { _id: "s", number_of_episodes_online: online, seasons: Object.keys(seasons).map((n) => ({ season_number: Number(n) })) }) } }) };
    }
    if (query.includes("getEpisodeLinks")) {
      if (linksFail) return { status: 503, body: "" };
      const found = [...query.matchAll(/(e\d+): getEpisodeLinks\(id: "([^"]+)"/g)];
      asked.push(...found.map((m) => m[2]));
      return { body: JSON.stringify({ data: Object.fromEntries(found.map(([, key, id]) => [key, { links_online: linked.includes(id) ? [{ server: "1" }] : [] }])) }) };
    }
    const n = variables.season;
    const items = seasons[n].map((count_links, i) => ({ _id: `${n}x${i + 1}`, slug: `serie-${n}x${i + 1}`, season_number: n, episode_number: i + 1, count_links }));
    return { body: JSON.stringify({ data: { eps: { pageInfo: { hasNextPage: false }, items } } }) };
  };
  fakeKino({ api, storage });
  return asked;
}
const listed = async () => (await (await load()).episodes("serie")).episodes.map((e) => `${e.season}x${e.number}`);

test("una temporada sin contar sale entera si el total del sitio la incluye", async () => {
  const asked = fakeChapters({ online: 4, seasons: { 1: [8, 8], 2: [null, null] } });
  assert.deepEqual(await listed(), ["1x1", "1x2", "2x1", "2x2"]);
  assert.deepEqual(asked, [], "no hace falta preguntar por cada capitulo");
});

test("los capitulos anunciados siguen fuera, sin preguntar por ellos", async () => {
  const asked = fakeChapters({ online: 2, seasons: { 1: [8, 8], 2: [null, 0] } });
  assert.deepEqual(await listed(), ["1x1", "1x2"]);
  assert.deepEqual(asked, []);
});

test("si solo una parte de los capitulos sin contar tiene video, se busca hasta cual y se recuerda", async () => {
  const nulls = (n) => Array(n).fill(null);
  const ids = (season, n) => Array.from({ length: n }, (_, i) => `${season}x${i + 1}`);
  const linked = [...ids(1, 14), ...ids(2, 3), ...ids(3, 7)];
  const mixed = { online: 25, seasons: { 1: nulls(30), 2: nulls(3), 3: nulls(7), 4: nulls(6), 5: [8, 0] }, linked, storage: new Map() };
  const asked = fakeChapters(mixed);
  assert.deepEqual(await listed(), [...linked, "5x1"]);
  assert.ok(asked.length <= 15, `la API solo admite 15 por minuto: ${asked.length}`);
  const again = fakeChapters(mixed);
  assert.deepEqual(await listed(), [...linked, "5x1"]);
  assert.deepEqual(again, [], "mientras el total no cambie no se vuelve a preguntar");
  fakeChapters({ ...mixed, storage: new Map(), linksFail: true });
  assert.deepEqual(await listed(), ["5x1"], "si la consulta falla, la ficha abre con lo seguro");
});

// ---------- quitar de "Seguir viendo" y "Finalizados" ----------
// `series`: { slug: { online, total, airing, seasons: { 1: capitulos } } }. El avance se guarda como en Kino.
function fakeShelves({ series = {}, entries = [], down } = {}) {
  const kept = new Map(entries.map((e, i) => [e.id, { fraction: 0.5, done: false, updatedAtMs: entries.length - i, ...e }]));
  let clock = 1000;
  const world = { series, kept, down };
  const detail = (slug) => {
    const s = world.series[slug];
    return s ? dorama(slug, { _id: slug, number_of_episodes_online: s.online, number_of_episodes: s.total, seasons: Object.keys(s.seasons).map((n) => ({ season_number: Number(n), status: s.airing ? "EN_EMISION" : "FINALIZADO", emision: Boolean(s.airing), emision_days: ["Lunes"] })) }) : null;
  };
  const api = async (url, { body }) => {
    const { query, variables } = JSON.parse(body);
    if (world.down) return { status: 503, body: "" };
    const answer = (data) => ({ body: JSON.stringify({ data }) });
    if (variables?.slug) return answer({ serie: detail(variables.slug) });
    if (query.includes("paginationEpisode")) {
      const s = world.series[variables.id];
      const items = Array.from({ length: s.seasons[variables.season] }, (_, i) => ({ _id: `${variables.season}x${i}`, slug: `${variables.id}-${variables.season}x${i + 1}`, season_number: variables.season, episode_number: i + 1, count_links: 5 }));
      return answer({ eps: { pageInfo: { hasNextPage: false }, items } });
    }
    const cards = [...query.matchAll(/ (t\d+): (\w+)\(filter: \{ slug: "([^"]+)"/g)];
    if (cards.length) return answer(Object.fromEntries(cards.map(([, key, what, slug]) => [key, what === "detailMovie" ? movie(slug) : detail(slug)])));
    return goodApi(url, { body });
  };
  fakeKino({ site: goodSite, api });
  kino.progress = {
    get: async (id) => kept.get(id) ?? null,
    set: async (e) => void kept.set(e.id, { ...JSON.parse(JSON.stringify(e)), updatedAtMs: clock++ }),
    clear: async (id) => void kept.delete(id),
    list: async () => [...kept.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs),
  };
  return world;
}
const seen = (ref, more = {}, resume = {}) => ({ id: ref.replace("/", "~"), ...more, resume: { ref, at: 1, ...(ref.includes("/") ? {} : { season: 1, episode: 2 }), ...resume } });
const ended = (ref, resume) => seen(ref, { done: true, fraction: 1 }, resume);
const shelfIds = (tree, row) => (byKey(tree, "inicio-" + row)?.children[0].children || []).map((n) => n.key.replace(`inicio-${row}-`, ""));
async function settle(app) {
  for (let i = 0; (await app.draw()).every && i < 20; i++) await app.press("adelantar");
  return app.draw();
}

test("la pulsacion larga quita un titulo de Seguir viendo y vuelve si se reproduce otra vez", async () => {
  for (const device of [PHONE, TV]) {
    const world = fakeShelves({ series: { ana: { online: 4, total: 4, seasons: { 1: 4 } }, eva: { online: 4, total: 4, seasons: { 1: 4 } } }, entries: [seen("ana"), seen("eva")] });
    const app = await openTab("inicio", device);
    const card = byKey(await app.draw(), "inicio-seguir-ana");
    const { menu } = await app.press(card.onLongPress.event, card.onLongPress.arg);
    assert.equal(menu.title, "Serie ana");
    assert.deepEqual(menu.items.map((i) => i.label), ["Quitar de Seguir viendo", "Marcar como finalizado"]);
    const { focus } = await app.press(menu.items[0].onTap, menu.items[0].arg);
    assert.equal(focus, device === TV ? "inicio-seguir-eva" : undefined);
    const tree = await app.draw();
    assert.deepEqual(shelfIds(tree, "seguir"), ["eva"]);
    assert.deepEqual(shelfIds(tree, "finalizados"), []);
    assert.equal(byKey(tree, "inicio-doramas")?.children[0].children[0].onLongPress, undefined, "solo en estas dos filas");
    assert.ok(!world.kept.has("ana"));
    await app.plugin.playerEvent({ type: "paused" }, { kind: "episode", ref: "ana-1x2", title: "Ana", positionMs: 30, durationMs: 60 });
    assert.deepEqual(shelfIds(await app.draw(), "seguir"), ["ana", "eva"]);
  }
});

test("marcar como finalizado lo pasa a la ultima fila, y de ahi tambien se quita", async () => {
  fakeShelves({ series: { ana: { online: 4, total: 16, airing: true, seasons: { 1: 4 } } }, entries: [seen("ana")] });
  const app = await openTab("inicio", PHONE);
  await app.press("finalizar", JSON.stringify({ id: "ana", row: "seguir" }));
  const tree = await settle(app);
  assert.deepEqual(shelfIds(tree, "seguir"), []);
  assert.deepEqual(shelfIds(tree, "finalizados"), ["ana"], "manda lo que dice la persona aunque siga en emision");
  const rows = nodesOf(tree).filter((n) => n.type === "SingleChildScrollView" && /^inicio-/.test(n.key)).map((n) => n.key);
  assert.equal(rows.at(-1), "inicio-finalizados");
  const { onLongPress } = byKey(tree, "inicio-finalizados-ana");
  const { menu } = await app.press(onLongPress.event, onLongPress.arg);
  assert.deepEqual(menu.items.map((i) => i.label), ["Quitar de Finalizados"]);
  await app.press(menu.items[0].onTap, menu.items[0].arg);
  assert.deepEqual(shelfIds(await app.draw(), "finalizados"), []);
});

test("al terminar pasan a Finalizados la pelicula y la serie completa, no la que sigue en emision", async () => {
  const world = fakeShelves({ series: {
    completa: { online: 2, total: 2, seasons: { 1: 2 } },
    emision: { online: 2, total: 12, airing: true, seasons: { 1: 2 } },
  } });
  const app = await openTab("inicio", PHONE);
  const finish = (ref) => app.plugin.playerEvent({ type: "ended" }, { kind: ref.includes("/") ? "movie" : "episode", ref, title: ref, positionMs: 60, durationMs: 60 });
  for (const ref of ["completa-1x2", "emision-1x2", "peliculas/peli"]) await finish(ref);
  const tree = await settle(app);
  assert.deepEqual(shelfIds(tree, "finalizados").sort(), ["completa", "peli"]);
  assert.deepEqual(shelfIds(tree, "seguir"), []);
  // Sube otro capitulo: vuelve a "Seguir viendo" al abrir otra vez.
  world.series.emision = { online: 3, total: 12, airing: true, seasons: { 1: 3 } };
  const again = await settle(await openTab("inicio", PHONE));
  assert.deepEqual(shelfIds(again, "seguir"), ["emision"]);
  assert.ok(JSON.stringify(byKey(again, "inicio-seguir-emision")).includes("Sigue: Capítulo 3"));
});

test("lo acabado antes de esta version se revisa: completo, con otra temporada o en emision", async () => {
  const many = Object.fromEntries(Array.from({ length: 6 }, (_, i) => ["s" + i, { online: 2, total: 2, seasons: { 1: 2 } }]));
  const world = fakeShelves({
    series: { ...many, sabuesos: { online: 4, total: 4, seasons: { 1: 2, 2: 2 } }, emision: { online: 2, total: 12, airing: true, seasons: { 1: 2 } } },
    entries: [ended("sabuesos"), ended("emision"), ended("borrada"), ...Object.keys(many).map((ref, i) => ended(ref, { at: i }))],
    down: true,
  });
  const offline = await settle(await openTab("inicio", PHONE));
  assert.deepEqual(shelfIds(offline, "finalizados"), [], "sin red no se da nada por finalizado");
  world.down = false;
  const tree = await settle(await openTab("inicio", PHONE));
  assert.deepEqual(shelfIds(tree, "seguir"), ["sabuesos"]);
  assert.ok(JSON.stringify(byKey(tree, "inicio-seguir-sabuesos")).includes("T2 · Cap. 1"));
  assert.deepEqual(shelfIds(tree, "finalizados"), ["s5", "s4", "s3", "s2", "s1", "s0"], "lo ultimo visto, primero");
  assert.equal(world.kept.get("emision").resume.closed, undefined);
});
