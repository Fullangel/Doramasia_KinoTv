// Revision diaria: ejecuta el plugin contra doramasia.com y falla si algo dejo de funcionar.
// No comprueba que el video se reproduzca: el navegador oculto solo existe dentro de Kino.
//   node scripts/revisar.mjs

const storage = new Map();
globalThis.kino = {
  log: () => {},
  error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
  storage: { get: (k) => storage.get(k) ?? null, set: (k, v) => storage.set(k, v) },
  fetch: (url, { timeoutMs = 15000, ...init } = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }),
  // Da por bueno cualquier servidor compatible: aqui se comprueba que los enlaces salgan.
  browser: { capture: async (url) => ({ media: [{ url: url + "/video.m3u8", headers: {} }] }) },
};

const plugin = await import("../plugin.js");

function need(ok, message) {
  if (!ok) throw new Error(message);
}

// Basta con que uno de varios titulos tenga enlaces: uno suelto puede no tener servidor.
async function anyResolves(refs) {
  const errors = [];
  for (const ref of refs) {
    try {
      const { label } = await plugin.resolve(ref);
      return `${ref} en ${label}`;
    } catch (e) {
      errors.push(`${ref}: ${e.message}`);
    }
  }
  throw new Error("ningun titulo dio enlaces. " + errors.join(" | "));
}

const checks = {
  async portada() {
    const rows = await plugin.home();
    need(rows.length >= 5, `solo ${rows.length} filas`);
    return `${rows.length} filas`;
  },
  async inicio() {
    // Una tras otra: despues de la primera, la portada ya esta guardada.
    for (const id of ["capitulos", "top", "emision", "peliculas", "portada"]) {
      need(await plugin.homeSection({ id, tab: "doramas" }), "la seccion " + id + " esta vacia");
    }
    const { items } = await plugin.widget();
    need(items.length, "el widget esta vacio");
    return `5 secciones y ${items.length} titulos en el widget`;
  },
  async buscador() {
    const items = await plugin.search({ q: "love" });
    need(items.length, "sin resultados para love");
    return `${items.length} resultados`;
  },
  async capitulos() {
    const { items } = await plugin.browse("doramas");
    need(items.length, "la lista de doramas esta vacia");
    const refs = [];
    for (const { ref } of items.slice(0, 5)) {
      const { episodes } = await plugin.episodes(ref);
      if (episodes.length) refs.push(episodes[0].ref);
    }
    need(refs.length, "ningun dorama tiene capitulos");
    return anyResolves(refs);
  },
  async avisos() {
    const { items } = await plugin.browse("emision");
    const [serie] = items;
    const posted = [];
    Object.assign(globalThis.kino, {
      device: "phone", appVersion: "1.2.0",
      progress: { list: async () => [] },
      library: { saved: async () => [{ title: serie.title, kind: "series" }] },
      notifications: { post: async (notice) => posted.push(notice) },
    });
    await plugin.job({ id: "capitulos" });
    // Se descuenta un capitulo de lo guardado: la siguiente vuelta tiene que avisar de el.
    const kept = JSON.parse(storage.get("avisos") || "{}");
    need(kept[serie.ref]?.online, "no se encontro el favorito " + serie.title);
    kept[serie.ref].online -= 1;
    storage.set("avisos", JSON.stringify(kept));
    await plugin.job({ id: "capitulos" });
    need(posted.length === 1, posted.length + " avisos en vez de uno");
    return `${posted[0].title}: ${posted[0].text}`;
  },
  async peliculas() {
    const { items } = await plugin.browse("peliculas");
    need(items.length, "la lista de peliculas esta vacia");
    return anyResolves(items.slice(0, 8).map((i) => i.ref));
  },
};

const results = await Promise.all(Object.entries(checks).map(async ([name, check]) => {
  try {
    console.log(`bien   ${name}: ${await check()}`);
    return true;
  } catch (e) {
    console.log(`FALLA  ${name}: ${e.message}`);
    return false;
  }
}));
process.exit(results.every(Boolean) ? 0 : 1);
