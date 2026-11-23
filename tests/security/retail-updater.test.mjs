import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { diaItem, diaPage, capraboPage, ametllerPage } = require('../fixtures/retail-pages.cjs');
const root = path.resolve(import.meta.dirname, '../..');
const source = fs.readFileSync(path.join(root, 'scripts/update-retail-prices.cjs'), 'utf8');
const original = JSON.parse(fs.readFileSync(path.join(root, 'data/retail-prices.es.json'), 'utf8'));
const aldi = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: {
    pageProps: {
      apiData: JSON.stringify([
        [
          'OFFER_GET',
          {
            req: { region: 'pen' },
            res: {
              algoliaDataMap: {
                1: {
                  objectID: '1',
                  name: 'Patatas',
                  productSlug: 'patatas-1',
                  isAvailable: true,
                  salesUnit: '3 kg',
                  currentPrice: { priceValue: 2.85, validFrom: 1793574000, validUntil: 1794178799 },
                },
              },
            },
          },
        ],
      ]),
    },
  },
})}</script>`;
const lidl = (invalid) =>
  `<div data-grid-data="${JSON.stringify({
    productId: '1',
    title: 'Patata',
    productType: 'RETAIL',
    canonicalPath: invalid ? '/unexpected-path' : '/p/patata/p1',
    regionsPrices: {
      1: {
        currentPrice: {
          price: 1.19,
          currencyCode: 'EUR',
          startDate: '2026-11-01T23:00Z',
          endDate: '2026-11-08T22:59:59Z',
          packaging: { text: '1 kg' },
        },
      },
    },
  }).replaceAll('"', '&quot;')}"></div>`;
async function run({
  fail = [],
  status = 429,
  invalidLidl = false,
  diaFruit,
  network = [],
  argv = [],
  writeError = false,
} = {}) {
  const calls = [],
    writes = [],
    moves = [],
    reports = [],
    logs = [],
    process = {
      exitCode: 0,
      argv: ['node', 'update-retail-prices.cjs', ...argv],
      env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: '/summary.md' },
    };
  const memory = {
    async readFile() {
      return JSON.stringify(original);
    },
    async mkdir() {},
    async writeFile(file, body) {
      if (writeError) throw new Error('Disk full');
      writes.push({ file, data: JSON.parse(body) });
    },
    async appendFile(file, body) {
      reports.push({ file, body });
    },
    async rename(from, to) {
      moves.push({ from, to });
    },
  };
  const promise = vm.runInNewContext(source, {
    __dirname: path.join(root, 'scripts'),
    Buffer,
    AbortController,
    process,
    console: {
      log(message) {
        logs.push(message);
      },
      error(message) {
        logs.push(message);
      },
    },
    setTimeout(fn, ms) {
      if (ms === 1100) queueMicrotask(fn);
      return 1;
    },
    clearTimeout() {},
    require(name) {
      if (name === 'node:fs/promises') return memory;
      if (name === 'node:path') return path;
      if (name === './lib/retail-parsers.cjs')
        return require('../../scripts/lib/retail-parsers.cjs');
      if (name === './lib/load-domain.cjs') return require('../../scripts/lib/load-domain.cjs');
      throw new Error('Unexpected import ' + name);
    },
    async fetch(input, options) {
      const url = new URL(input);
      const retailer = url.hostname.includes('mercadona')
        ? 'mercadona'
        : url.hostname.includes('aldi')
          ? 'aldi'
          : url.hostname.includes('dia.es')
            ? 'dia'
            : url.hostname.includes('caprabo')
              ? 'caprabo'
              : url.hostname.includes('ametller')
                ? 'ametller'
                : 'lidl';
      calls.push({ url: input, options });
      if (network.includes(retailer)) throw new TypeError('fetch failed');
      let body;
      if (retailer === 'mercadona') {
        const id = Number(url.pathname.split('/').at(-2));
        const sku = (id === 72 ? 77 : id) + 10000;
        body = JSON.stringify({
          id,
          categories: [
            {
              products: [
                {
                  id: String(sku),
                  display_name: 'Producto de ensayo',
                  published: true,
                  status: null,
                  share_url: `https://tienda.mercadona.es/product/${sku}/ensayo`,
                  price_instructions: {
                    unit_price: '1.995',
                    selling_method: 0,
                    unit_size: 1,
                    size_format: 'kg',
                  },
                },
              ],
            },
          ],
        });
      } else
        body =
          retailer === 'aldi'
            ? aldi
            : retailer === 'dia'
              ? url.pathname.endsWith('/L105') && diaFruit !== undefined
                ? diaFruit
                : diaPage()
              : retailer === 'caprabo'
                ? capraboPage()
                : retailer === 'ametller'
                  ? ametllerPage()
                  : lidl(invalidLidl);
      return {
        ok: !fail.includes(retailer),
        status: fail.includes(retailer) ? status : 200,
        body: (async function* () {
          yield Buffer.from(body);
        })(),
      };
    },
  });
  await promise;
  return { calls, writes, moves, reports, logs, exitCode: process.exitCode };
}
test('actualizador completo: 44 lecturas fijas sin sesiones y escritura atómica solo del catálogo', async () => {
  const result = await run();
  assert.equal(result.calls.length, 44);
  assert.equal(result.writes.length, 1);
  assert.equal(result.moves.length, 1);
  assert.equal(result.exitCode, 0);
  assert.equal(result.writes[0].data.entries.length, 21);
  assert.equal(
    result.writes[0].data.entries.filter((p) => p.id === 'mercadona:10077:bcn1').length,
    1,
  );
  assert.ok(result.writes[0].file.endsWith('retail-prices.es.json.tmp'));
  assert.ok(result.moves[0].to.endsWith('retail-prices.es.json'));
  for (const { options } of result.calls) assert.equal(options.credentials, 'omit');
});
test('fuente no disponible: publica las demás, conserva fechas y avisa sin fallar', async () => {
  const result = await run({ fail: ['aldi'] }),
    feed = result.writes[0].data;
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    feed.entries.filter((p) => p.retailer === 'aldi'),
    original.entries.filter((p) => p.retailer === 'aldi'),
  );
  assert.equal(feed.sources.find((s) => s.retailer === 'aldi').status, 'failed');
  assert.ok(result.logs.some((line) => line.startsWith('::warning ')));
  assert.match(result.reports[0].body, /Actualización parcial/);
  assert.match(result.reports[0].body, /aldi\/weekly: fuente no disponible/);
});

test('403 de Caprabo detiene esa cadena, conserva sus precios y permite publicar el resto', async () => {
  const result = await run({ fail: ['caprabo'], status: 403 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.calls.filter(({ url }) => url.includes('caprabo')).length, 1);
  assert.deepEqual(
    result.writes[0].data.entries.filter((p) => p.retailer === 'caprabo'),
    original.entries.filter((p) => p.retailer === 'caprabo'),
  );
  assert.match(result.reports[0].body, /Caprabo \| 0\/8/);
});

test('errores de red y HTTP 503 son indisponibilidad parcial; HTTP 404 sigue siendo error', async () => {
  for (const options of [{ network: ['aldi'] }, { fail: ['aldi'], status: 503 }]) {
    const result = await run(options);
    assert.equal(result.exitCode, 0);
    assert.equal(result.writes[0].data.sources.find((s) => s.retailer === 'aldi').status, 'failed');
  }
  const result = await run({ fail: ['aldi'], status: 404 });
  assert.equal(result.exitCode, 1);
  assert.match(result.reports[0].body, /error de datos o configuración/);
});

test('fruta DIA sin productos admisibles retira precios anteriores sin marcar error', async () => {
  for (const page of [
    diaPage([]),
    diaPage([diaItem({ average_weight: 250 }), diaItem({ sku_id: '2', units_in_stock: 0 })]),
  ]) {
    const result = await run({ diaFruit: page });
    assert.equal(result.exitCode, 0);
    assert.equal(
      result.writes[0].data.entries.filter(
        (p) => p.retailer === 'dia' && p.group === 'category:fruit',
      ).length,
      0,
    );
    assert.equal(result.writes[0].data.sources.find((s) => s.retailer === 'dia').status, 'ok');
  }
});

test('una página DIA sin estructura de catálogo sigue siendo error y conserva sus datos', async () => {
  const result = await run({ diaFruit: '<html>Unavailable</html>' });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(
    result.writes[0].data.entries.filter(
      (p) => p.retailer === 'dia' && p.group === 'category:fruit',
    ),
    original.entries.filter((p) => p.retailer === 'dia' && p.group === 'category:fruit'),
  );
});

test('DIA pasta usa la URL canónica y mantiene el rechazo de redirecciones', async () => {
  const result = await run();
  const pasta = result.calls.find(({ url }) => url.endsWith('/L2044'));
  assert.equal(
    pasta.url,
    'https://www.dia.es/arroz-pastas-y-legumbres/macarrones-espaguetis-y-pastas/c/L2044',
  );
  assert.equal(pasta.options.redirect, 'error');
});

test('una ejecución limitada a una cadena que falla no renueva ni escribe otras fuentes', async () => {
  const result = await run({ argv: ['--retailer', 'caprabo'], fail: ['caprabo'], status: 403 });
  assert.equal(result.exitCode, 1);
  assert.equal(result.calls.length, 1);
  assert.equal(result.writes.length, 0);
});

test('un fallo al guardar el catálogo sigue devolviendo error', async () => {
  const result = await run({ writeError: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.moves.length, 0);
});
test('si fallan todas las fuentes no escribe ni reintenta ni sustituye el archivo', async () => {
  const result = await run({ fail: ['mercadona', 'aldi', 'lidl', 'dia', 'caprabo', 'ametller'] });
  assert.equal(result.exitCode, 1);
  assert.equal(result.calls.length, 6);
  assert.equal(result.writes.length, 0);
  assert.equal(result.moves.length, 0);
});
test('valida el contrato normalizado de cada fuente antes de publicar enlaces o precios', async () => {
  const result = await run({ invalidLidl: true }),
    feed = result.writes[0].data;
  assert.equal(result.exitCode, 1);
  assert.deepEqual(
    feed.entries.filter((p) => p.retailer === 'lidl'),
    original.entries.filter((p) => p.retailer === 'lidl'),
  );
});
