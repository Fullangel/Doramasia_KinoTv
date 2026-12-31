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
  const kept = JSON.parse(storage.get("portada"));
  storage.set("portada", JSON.stringify({ ...kept, at: kept.at - ms }));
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
    const saved = storage.get("portada");
    fakeKino({ site, api: goodApi, storage });
    assert.equal(JSON.stringify(await (await load()).home()), JSON.stringify(rows));
    assert.equal(storage.get("portada"), saved);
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
  assert.equal(storage.has("portada"), false);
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
  fakeKino({ site: goodSite, api: goodApi, storage: new Map([["portada", "{roto"]]) });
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
