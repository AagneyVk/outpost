export function addPrivateEngineLoader(bundle) {
  const replacements = [
    ['let _engine;', `let _privateGeckoUrl;
const privateGeckoBlobUrl = (cpuCount) => {
    if (cpuCount !== 2 && cpuCount !== 4) throw Error('Unsupported private CPU count.');
    const cpu = 'var _emscripten_num_logical_cores = () => navigator["hardwareConcurrency"];';
    if (geckosource_namespaceObject.split(cpu).length !== 2) throw Error('Private CPU normalization unavailable.');
    const utcDate = class OutpostUtcDate extends Date {
        constructor(...args) { super(...(args.length > 1 ? [Date.UTC(...args)] : args)); }
        getTimezoneOffset() { return 0; }
        getFullYear() { return super.getUTCFullYear(); }
        getYear() { return this.getFullYear() - 1900; }
        getMonth() { return super.getUTCMonth(); }
        getDate() { return super.getUTCDate(); }
        getDay() { return super.getUTCDay(); }
        getHours() { return super.getUTCHours(); }
        getMinutes() { return super.getUTCMinutes(); }
        getSeconds() { return super.getUTCSeconds(); }
    };
    const glue = geckosource_namespaceObject.replace(cpu, 'var _emscripten_num_logical_cores = () => ' + cpuCount + ';')
        .replace(/\\bnew Date\\b/g, 'new OutpostUtcDate');
    return _privateGeckoUrl ??= toBlobUrl(utcDate.toString() + ';\\n' + glue);
};
let _engine;`],
    ['function loadEngine() {', 'function loadEngine(privateDevice) {'],
    ['s.src = geckoBlobUrl();', 's.src = privateDevice ? privateGeckoBlobUrl(privateDevice) : geckoBlobUrl();'],
    ['const createGecko = await loadEngine();', 'const createGecko = await loadEngine(this.opts.privateCpuCount);'],
    ['moduleOpts.mainScriptUrlOrBlob = geckoBlobUrl();',
      'moduleOpts.mainScriptUrlOrBlob = this.opts.privateCpuCount ? privateGeckoBlobUrl(this.opts.privateCpuCount) : geckoBlobUrl();']
  ];
  for (const [before, after] of replacements) {
    if (bundle.split(before).length !== 2) throw Error('Unexpected Gecko loader: ' + before);
    bundle = bundle.replace(before, after);
  }
  return bundle;
}
