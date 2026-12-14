const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = path.join(__dirname, 'model_simulasi_bawang_testing.html');

function loadModel(file, requestWeather) {
  const source = fs.readFileSync(file, 'utf8').split('<script>').at(-1).split('</script>')[0];
  new Function(source);
  const part = (start, end) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, start);
    return source.slice(from, to);
  };
  const input = part('    const BPS =', '    const inp');
  const simulation = part('    function sim(', '    const num =');
  const profile = part('    function getBpsParams(', '    $(\'cal_mode\').onchange');
  const metrics = part('    function evalStats(', '    (function selfCheckEvalStats');
  const calendar = part('    const DATE_OFFSETS', '    function parseYearInput(');
  const weather = part('    const doy =', '    function demo(');
  const loader = part('    async function getWeather(', '    async function go(');
  const core = [input, weather, loader, calendar, profile, metrics].join('\n');
  const model = new Function('fetch', core + `
    const INFO = {};
    const inputs = Object.fromEntries(G.flatMap(([, group]) => group.map(([key,,value]) => [key, value])));
    for (const [loc, profile] of Object.entries(LOC)) {
      for (const [key, value] of Object.entries(profile)) inputs[loc + '_' + key] = value;
    }
    inputs.src = 'om_seamless';
    function $(id) { return { value: inputs[id] }; }
    return {
      BPS, csvObjs, toW, sim, getBpsParams, dateCandidates, seasonalPlantings, omet,
      fitAnnualHybrid: typeof fitAnnualHybrid === 'function' ? fitAnnualHybrid : null,
      applyAnnualHybrid: typeof applyAnnualHybrid === 'function' ? applyAnnualHybrid : null,
      cropWeatherToMd, evalYearLoc, evalStats, brebesHarvestPeriods, checkWeatherCoverage, loadMultiYear,
      plantingDate: typeof plantingDate === 'function' ? plantingDate : null,
      harvestGroup: typeof harvestGroup === 'function' ? harvestGroup : null,
      weatherMetadata: typeof weatherMetadata === 'object' ? weatherMetadata : null,
      verifiedWeather: typeof verifiedWeather === 'function' ? verifiedWeather : null
    };
  `)(requestWeather);
  return model;
}

const model = loadModel(html);
const day = (date, overrides = {}) => ({
  d: new Date(date + 'T00:00:00Z'), T: 27, rh: 80, ch: 1, rs: 20, u: 1, ...overrides
});
const continuous = (date, length, temperature = 27) => Array.from({ length }, (_, i) => ({
  ...day(date, { T: temperature }),
  d: new Date(Date.parse(date + 'T00:00:00Z') + i * 864e5)
}));

function testCalendar() {
  const beforeJanuary = model.dateCandidates('01-10');
  assert.deepEqual(beforeJanuary.map(rule => model.plantingDate(2024, rule)),
    ['2023-12-13', '2024-01-10', '2024-02-07']);
  const afterDecember = model.dateCandidates('12-20');
  assert.equal(model.plantingDate(2024, afterDecember.at(-1)), '2025-01-17');
  assert.equal(model.plantingDate(2024, { md: '02-29' }), '2024-02-29');
  assert.equal(model.plantingDate(2023, { md: '02-29' }), null);

  const weather = continuous('2023-12-01', 410);
  const params = model.getBpsParams('Brebes');
  const run = model.evalYearLoc(params, weather, '2024', 'Brebes', 'single', beforeJanuary[0], true);
  assert.equal(run.runs[0].planting, '2023-12-13');
  assert.ok(run.runs[0].harvest.startsWith('2024-'));
  assert.equal(run.runs[0].weight, 1);
  assert.equal(model.harvestGroup('2024', 'Brebes', 'multi', { group: 0 }, '2024-07-01'), 1);
  assert.equal(model.harvestGroup('2024', 'Brebes', 'multi', { group: 2 }, '2025-01-01'), -1);

  const usingDinas = model.evalYearLoc(params, weather, '2024', 'Brebes', 'multi', undefined, true);
  assert.ok(Number.isFinite(usingDinas.simFresh));
  const areas = model.brebesHarvestPeriods(2024);
  for (const [group, period] of areas.entries()) {
    const runs = usingDinas.runs.filter(item => item.group === group);
    assert.ok(runs.length);
    assert.ok(runs.every(item => Math.floor((Number(item.harvest.slice(5, 7)) - 1) / 4) === group));
    assert.ok(Math.abs(runs.reduce((total, item) => total + item.weight, 0) - period.weight) < 1e-12);
  }
  assert.ok(usingDinas.warnings.some(warning => warning.includes('Bulan panen Dinas')));
  const unevenWeather = continuous('2024-01-01', 500).map(row =>
    row.d < new Date('2024-05-20T00:00:00Z') ? { ...row, T: 19 } : row);
  const reassigned = model.evalYearLoc(params, unevenWeather, '2024', 'Brebes', 'multi', undefined, true);
  assert.ok(Number.isFinite(reassigned.simFresh));
  const moved = reassigned.runs.find(item => item.plannedGroup === 0 && item.group === 1);
  assert.ok(moved?.harvest.startsWith('2024-05-') && reassigned.warnings.some(warning => warning.includes(moved.harvest)));
  assert.ok(Math.abs(reassigned.runs.filter(item => item.group === 1).reduce((sum, item) => sum + item.weight, 0) - areas[1].weight) < 1e-12);
  const slowWeather = continuous('2024-01-01', 590, 16.5);
  const missing = model.evalYearLoc(params, slowWeather, '2024', 'Brebes', 'multi', undefined, true);
  assert.equal(missing.simFresh, null);
  assert.match(missing.warnings.join(' '), /Periode tanpa simulasi: Jan–Apr.*bobot tetap/);
  assert.ok(missing.runs.filter(item => item.group < 0).every(item => item.weight === 0));
  assert.match(model.checkWeatherCoverage({ 2024: { Brebes: slowWeather } }, ['2024'], 'Brebes', params, 'multi', null),
    /tidak ada simulasi untuk Jan–Apr/);
  console.log('PASS kalender lintas tahun, tahun kabisat, bobot aktual, dan periode kosong');
}

function testMechanisticYield() {
  const weather = continuous('2024-01-01', 410);
  const params = { ...model.getBpsParams('Brebes'), fbk: .16, effLahan: .80 };
  const result = model.sim(params, weather);
  const dry = result.umbi.at(-1), fresh = result.umbiSegar.at(-1);
  assert.equal(dry, result.wu.at(-1) * .01);
  assert.ok(Math.abs(fresh - dry * 5) < 1e-10);
  assert.equal(model.sim({ ...params, effLahan: .70 }, weather).umbi.at(-1), dry);
  const annual = model.evalYearLoc(params, weather, '2024', 'Brebes', 'multi', undefined, true);
  assert.ok(Math.abs(annual.simFresh - annual.runs.reduce((sum, run) => sum + run.fresh * run.weight, 0)) < 1e-10);
  assert.ok(Math.abs(annual.simDry - annual.runs.reduce((sum, run) => sum + run.dry * run.weight, 0)) < 1e-10);
  const original = model.BPS.Brebes[2024];
  try {
    model.BPS.Brebes[2024] = 99;
    assert.equal(model.evalYearLoc(params, weather, '2024', 'Brebes').simFresh, annual.simFresh);
  } finally { model.BPS.Brebes[2024] = original; }
  console.log('PASS konversi panen, bobot tahunan, dan hasil bebas dari nilai BPS');
}

function testBrebesWaterStress() {
  const params = model.getBpsParams('Brebes');
  const dryDays = continuous('2024-01-01', 150).map(row => ({ ...row, ch: 0 }));
  const irrigated = model.sim(params, dryDays);
  const events = irrigated.irr.flatMap((amount, day) => amount > 0 ? [{ amount, day }] : []);
  assert.ok(events.length > 2);
  assert.ok(events.every(({ amount, day }, index) =>
    amount <= params.irrMax && (!index || day - events[index - 1].day >= params.irrInterval)));
  const wetDays = dryDays.map(row => ({ ...row, ch: 45 }));
  const noPenalty = model.sim({ ...params, excessWaterSensitivity: 0 }, wetDays);
  const wetStress = model.sim({ ...params, excessWaterSensitivity: .025 }, wetDays);
  assert.ok(wetStress.pc.some(value => value > 0));
  assert.ok(wetStress.umbiSegar.at(-1) < noPenalty.umbiSegar.at(-1));
  assert.equal(wetStress.n, noPenalty.n);
  console.log('PASS interval dan volume irigasi Brebes serta respons cekaman basah');
}

function testAnnualHybrid() {
  const training = [
    { yr: 2017, obs: 8.2, sim: 7 },
    { yr: 2018, obs: 8.8, sim: 9 },
    { yr: 2019, obs: 9.6, sim: 8 },
    { yr: 2020, obs: 10.1, sim: 11 }
  ];
  const fit = model.fitAnnualHybrid(training);
  const forecast = { yr: 2021, obs: 12, sim: 10 };
  const first = model.applyAnnualHybrid(forecast, fit);
  const after = model.applyAnnualHybrid({ ...forecast, obs: 99 }, fit);
  assert.equal(first.sim, after.sim);
  assert.equal(first.rawSim, forecast.sim);
  assert.ok(fit.weatherWeight >= 0 && fit.weatherWeight <= 1);
  assert.ok(Number.isFinite(first.sim));
  console.log('PASS prediksi hibrida terkunci dan bebas dari BPS tahun uji');
}

function testCsvAndContinuity() {
  const cases = [
    'tgl,suhu,rh,ch,angin,rs\n2024-04-01,26.5,75,1.5,1.2,20.1',
    'tgl;suhu;rh;ch;angin;rs\n2024-04-01;26.5;75;1.5;1.2;20.1',
    '\uFEFFtgl;suhu;rh;ch;angin;rs\r\n2024-04-01;26,5;75;1,5;1,2;20,1',
    '"tgl","suhu","rh","ch","angin","rs"\n2024-04-01,"26,5",75,"1,5","1,2","20,1"'
  ];
  for (const input of cases) {
    const [row] = model.toW(model.csvObjs(input), 'Brebes', '');
    assert.deepEqual([row.T, row.rh, row.ch, row.u, row.rs], [26.5, 75, 1.5, 1.2, 20.1]);
  }
  assert.throws(() => model.csvObjs('tgl;suhu,rh\n2024-04-01;26,5;75'), /Delimiter CSV ambigu/);
  assert.throws(() => model.csvObjs('tgl,suhu,rh,ch,angin,rs\n2024-04-01,26,5,75,0,1,20'), /seharusnya 6/);
  assert.throws(() => model.csvObjs('tgl,suhu\n2024-04-01,"26,5'), /Format kutip/);
  const row = model.csvObjs(cases[0])[0];
  for (const [key, value, field] of [
    ['suhu', '-999', 'suhu'], ['rh', '101', 'kelembapan'], ['ch', '-1', 'curah hujan'], ['rs', '20,4.1', 'radiasi']
  ]) assert.throws(() => model.toW([{ ...row, [key]: value }], 'Brebes', ''), new RegExp(field));
  assert.throws(() => model.toW([row, { ...row, tgl: '2024-04-03' }], 'Brebes', ''), /hilang.*2024-04-02/);
  assert.throws(() => model.toW([row, { ...row }], 'Brebes', ''), /ganda.*2024-04-01/);
  assert.throws(() => model.toW([{ ...row, tgl: '2024-04-02' }, row], 'Brebes', ''), /urutan.*terbalik/i);
  assert.throws(() => model.cropWeatherToMd([day('2024-02-28'), day('2024-03-01')], '2024-02-28'),
    /hilang.*2024-02-29/);
  console.log('PASS CSV, penolakan format ambigu, validasi variabel, dan kontinuitas tanggal');
}

async function testProvenance() {
  let requestedUrl;
  const mock = loadModel(html, async url => {
    requestedUrl = new URL(url);
    return { ok: true, json: async () => ({
      latitude: -6.9, longitude: 109, elevation: 7, timezone: 'Asia/Jakarta',
      daily_units: { shortwave_radiation_sum: 'MJ/m²' },
      daily: { time: ['2024-04-01'], temperature_2m_mean: [27], precipitation_sum: [1], shortwave_radiation_sum: [19] },
      hourly: { time: ['2024-04-01T00:00'], relative_humidity_2m: [80], wind_speed_10m: [2] }
    }) };
  });
  const rows = await mock.omet('Brebes', '2024-04-01', 0, 'era5_seamless');
  const metadata = mock.weatherMetadata.get(rows);
  assert.equal(requestedUrl.searchParams.get('models'), 'era5_seamless');
  assert.deepEqual(metadata.requestedCoordinates, { latitude: -6.87, longitude: 109.04, elevation: 7 });
  assert.deepEqual(metadata.gridCoordinates, { latitude: -6.9, longitude: 109 });
  assert.deepEqual([metadata.start, metadata.end, metadata.units.rs], ['2024-04-01', '2024-04-01', 'MJ/m²/hari']);
  const w = continuous('2024-01-01', 366);
  mock.verifiedWeather(w, 'Brebes', { source: 'Uji' });
  const base = mock.getBpsParams('Brebes');
  const evaluated = mock.evalYearLoc(base, w, '2024', 'Brebes', 'multi', undefined, true);
  assert.equal(evaluated.weather.source, 'Uji');
  assert.ok(evaluated.runs.every(run => run.params.rue === base.rue && run.params.irr === 1));
  const candidate = mock.dateCandidates('01-10')[0];
  const loaded = await mock.loadMultiYear(['2024'], 'single', [candidate]);
  assert.equal(requestedUrl.searchParams.get('start_date'), '2023-12-13');
  assert.ok(loaded['2024'].Brebes.length && loaded['2024'].Dieng.length);
  console.log('PASS metadata cuaca, tanggal simulasi, dan parameter efektif');
}

function testExport() {
  const source = fs.readFileSync(html, 'utf8');
  const start = source.indexOf('    function exportBpsTables(');
  const end = source.indexOf('    async function runBpsValidation(', start);
  const writer = new Function('XLSX', `
    const window = { XLSX };
    const CAL_MODE_LOCKED = 'multi', CAL_ROWS = [];
    const VAL_ROWS = [{
      loc: 'Brebes', yr: '2024', weather: { source: 'Uji', units: { rs: 'MJ/m²/hari' } }, warnings: ['Cakupan parsial'],
      runs: [{ group: 1, planting: '2024-04-01', harvest: '2024-06-02', weight: 0.2, fresh: 11, params: { rue: 1 } }]
    }];
    const HARVEST_PERIODS = ['Jan–Apr', 'Mei–Agu', 'Sep–Des'];
    const harvestGroupLabel = (_, __, group) => HARVEST_PERIODS[group];
    const evaluationTables = () => ({ summary: [], annual: [] });
    const harvestAuditTable = () => [['Umbi kering']];
    ${source.slice(start, end)}
    exportBpsTables();
  `);
  let workbook;
  writer({ utils: { book_new: () => ({}), aoa_to_sheet: rows => rows, book_append_sheet: (book, sheet, name) => { book[name] = sheet; } },
    writeFile: book => { workbook = book; } });
  const record = workbook['Jejak Simulasi'][1];
  assert.deepEqual(record.slice(3, 8), ['2024-04-01', '2024-06-02', 'Mei–Agu', 'Mei–Agu', 0.2]);
  assert.equal(JSON.parse(record[9]).units.rs, 'MJ/m²/hari');
  assert.equal(JSON.parse(record[10]).rue, 1);
  console.log('PASS ekspor tanggal tanam/panen, bobot dan metadata per simulasi');
}

function archivedRows(archive) {
  const { daily, hourly } = archive;
  return daily.time.map((date, i) => {
    let humidity = 0, wind = 0;
    for (let h = i * 24; h < (i + 1) * 24; h++) {
      assert.ok(hourly.time[h].startsWith(date) && Number.isFinite(hourly.relative_humidity_2m[h]) &&
        Number.isFinite(hourly.wind_speed_10m[h]));
      humidity += hourly.relative_humidity_2m[h];
      wind += hourly.wind_speed_10m[h];
    }
    return day(date, {
      T: daily.temperature_2m_mean[i], ch: daily.precipitation_sum[i], rs: daily.shortwave_radiation_sum[i],
      rh: humidity / 24, u: Math.max(.3, wind / 24 * .75)
    });
  });
}

function compare(previousFile, era5File, brebesFile, diengFile) {
  const previous = loadModel(previousFile);
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const archive = {
    'ERA5-Seamless': {
      files: read(era5File),
      params: [[1, .028, .55, .55, .75], [1.3, .028, .8, .55, .75]]
    }
  };
  if (brebesFile && diengFile) archive['Best Match'] = {
    files: [read(brebesFile), read(diengFile)],
    params: [[1, .028, .55, .55, .75], [1.8, .024, .85, .45, .75]]
  };
  for (const [source, { files, params }] of Object.entries(archive)) {
    for (const [index, loc] of ['Brebes', 'Dieng'].entries()) {
      const weather = archivedRows(files[index]);
      model.verifiedWeather(weather, loc, { source });
      const [rue, sla, pu, k, pd] = params[index];
      const locked = { ...model.getBpsParams(loc), rue, sla, pu, k, pd };
      const annual = Object.entries(model.BPS[loc]).map(([yr, obs]) => {
        const before = previous.evalYearLoc(locked, weather, yr, loc, 'multi').simFresh;
        const after = model.evalYearLoc(locked, weather, yr, loc, 'multi', undefined, true);
        assert.ok(Number.isFinite(after.simFresh), `${loc} ${yr}: ${after.warnings.join(' ')}`);
        assert.ok(Math.abs(after.simFresh - after.simDry * locked.effLahan / locked.fbk) < 1e-9);
        return { yr, obs, before, after: after.simFresh, warnings: after.warnings };
      });
      const measures = (rows, key) => {
        const { rmse, mae, mbe, nse, r2 } = model.evalStats(rows.map(row => ({ obs: row.obs, sim: row[key] })));
        return { rmse, mae, mbe, nse, r2 };
      };
      console.log(JSON.stringify({ source, loc, annual,
        calibration: { before: measures(annual.slice(0, 6), 'before'), after: measures(annual.slice(0, 6), 'after') },
        validation: { before: measures(annual.slice(6), 'before'), after: measures(annual.slice(6), 'after') }
      }));
    }
  }
  console.log('PASS perbandingan historis dan identitas konversi panen');
}

(async () => {
  testCalendar();
  testMechanisticYield();
  testBrebesWaterStress();
  testAnnualHybrid();
  testCsvAndContinuity();
  await testProvenance();
  testExport();
  // Optional regression against actual archives. No grid optimization is invoked.
  if (process.argv[2] === '--compare') compare(...process.argv.slice(3));
})().catch(error => { console.error(error); process.exitCode = 1; });
