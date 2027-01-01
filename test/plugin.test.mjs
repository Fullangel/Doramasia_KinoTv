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
// `dates`: fechas de los capitulos pendientes de cada serie.
function fakeWeek({ dates = {}, saved = [], places = [], storage, appVersion = "1.3.0" } = {}) {
  const posted = [];
  const cleared = [];
  const fake = fakeKino({
    storage,
    api: async (url, { body }) => {
      const { query } = JSON.parse(body);
      if (query.includes("paginationDorama")) return { body: JSON.stringify({ data: { list: { pageInfo: { hasNextPage: false }, items: WEEKLY } } }) };
      const found = [...query.matchAll(/(t\d+): paginationEpisode\([^{]*filter: \{ serie_id: "id-([^"]+)"/g)];
      return { body: JSON.stringify({ data: Object.fromEntries(found.map(([, key, slug]) => [key, { items: (dates[slug] || []).map((date, i) => ({ episode_number: i + 4, season_number: 1, slug: `${slug}-1x${i + 4}`, air_date: String(Date.parse(date)), count_links: null })) }])) }) };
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
    const draw = async (more) => JSON.stringify(await plugin.screen({ state: { ...state, ...more }, ...device }));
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

test("el aviso de hoy cabe en una tarea y abre el calendario", async (t) => {
  freeze(t);
  const { requests, posted } = fakeWeek({ saved: ["Serie jueves"] });
  await runToday();
  assert.ok(requests.length <= 10 && requests.reduce((sum, r) => sum + r.timeoutMs, 0) < 20000);
  const answer = await (await load()).screenEvent({ name: "open", state: {}, device: "phone", caps: ["immersive"], route: { name: "main", params: {}, args: posted[0].go.screen.args } });
  assert.equal(answer.state.tab, "calendario");
});
