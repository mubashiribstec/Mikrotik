/*
 * Builds the single-file program.
 *
 *   node packaging/build-exe.js                      for this computer's system
 *   node packaging/build-exe.js --node path/node.exe a Windows exe from another system
 *
 * esbuild puts the server and its packages in one script. Node's own --build-sea then puts that
 * script and the app's files into a copy of node. Files are read from memory (lib/runtime.js);
 * nothing is unpacked. The result is NOT code-signed.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'build');
const PIN = require('./node.json');
const PKG = require('../package.json');
const at = (...p) => path.join(ROOT, ...p);

const ASSETS = [
  ...require('../build.js').builtFiles().map(f => `dist/${f}`),
  'node_modules/react/umd/react.production.min.js', 'node_modules/react-dom/umd/react-dom.production.min.js',
  'assets/brand/favicon.ico', 'assets/brand/xplobox-favicon-32.png', 'assets/brand/xplobox-apple-touch-icon-180.png',
  'assets/brand/xplobox-logo-transparent-1024.png', 'assets/brand/xplobox-icon-512.png',
  'assets/fonts/inter.woff2', 'assets/fonts/jetbrains-mono.woff2',
];

async function bundle() {
  const { build } = require('esbuild');
  const r = await build({
    entryPoints: [at('lib/launcher.js')], outfile: path.join(OUT, 'bundle.js'),
    bundle: true, platform: 'node', format: 'cjs', target: `node${PIN.version.split('.')[0]}`,
    minifySyntax: true, minifyWhitespace: true, legalComments: 'none', metafile: true, logLevel: 'warning',
    // Not needed or not possible inside the exe. Each of these has a tested fallback:
    // ssh2 and ws use plain JavaScript/WebAssembly without the native add-ons.
    external: ['*.node', 'cpu-features', 'bufferutil', 'utf-8-validate', './build.js'],
  });
  return Object.keys(r.metafile.inputs);
}

// Licence texts of everything that ends up inside (MIT and similar require shipping them).
function licenses(inputs, nodeLicense) {
  const dirs = new Set([...inputs, ...ASSETS].map(f => (/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/.exec(f.replace(/\\/g, '/')) || [])[0]).filter(Boolean));
  const parts = [`XploBox ${PKG.version}\n\n${fs.readFileSync(at('LICENSE'), 'utf8')}`];
  for (const d of [...dirs].sort()) {
    const p = JSON.parse(fs.readFileSync(at(d, 'package.json'), 'utf8'));
    const file = fs.readdirSync(at(d)).find(f => /^(licen[cs]e|copying)/i.test(f));
    parts.push(`${p.name} ${p.version} (${typeof p.license === 'string' ? p.license : 'see below'})\n\n${file ? fs.readFileSync(at(d, file), 'utf8') : `Licence text: ${(p.repository && p.repository.url) || p.homepage || 'not included by the package'}`}`);
  }
  parts.push(fs.readFileSync(at('assets/fonts/OFL.txt'), 'utf8'));
  parts.push(`Node.js ${PIN.version}\n\n${nodeLicense}`);
  return parts.join(`\n\n${'='.repeat(78)}\n\n`);
}

// Icon and version details that Windows shows. Also drops Node's signature: it would be invalid
// on a changed file.
async function brandWindowsExe(source, target) {
  const { NtExecutable, NtExecutableResource, Resource, Data } = await import('resedit');
  const exe = NtExecutable.from(fs.readFileSync(source), { ignoreCert: true });
  exe.newHeader.optionalHeader.subsystem = 2; // a window program: Windows opens no console for it
  const res = NtExecutableResource.from(exe);
  const lang = 1033, codepage = 1200;
  const groups = Resource.IconGroupEntry.fromEntries(res.entries);
  const icons = Data.IconFile.from(fs.readFileSync(at('assets/windows/xplobox.ico'))).icons.map(i => i.data);
  for (const g of groups.length ? groups : [{ id: 1, lang }]) Resource.IconGroupEntry.replaceIconsForResource(res.entries, g.id, g.lang, icons);
  const v = [...PKG.version.split(/[.-]/).slice(0, 3).map(Number), 0];
  for (const old of Resource.VersionInfo.fromEntries(res.entries)) {
    for (const l of old.getAllLanguagesForStringValues()) old.removeAllStringValues(l);
    old.lang = lang;
    old.setFileVersion(...v, lang); old.setProductVersion(...v, lang);
    old.setStringValues({ lang, codepage }, {
      ProductName: 'XploBox', FileDescription: 'XploBox - Easy MikroTik Manager', FileVersion: PKG.version, ProductVersion: PKG.version,
      OriginalFilename: 'XploBox.exe', InternalName: 'XploBox', LegalCopyright: 'MIT License. Contains Node.js and other open-source software (XploBox --licenses).',
    });
    old.outputToResourceEntries(res.entries);
  }
  res.outputResource(exe);
  fs.writeFileSync(target, Buffer.from(exe.generate()));
}

const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function main() {
  if (process.versions.node !== PIN.version) throw new Error(`Build with Node ${PIN.version} (packaging/node.json), not ${process.versions.node}.`);
  const i = process.argv.indexOf('--node'), node = i > 0 ? path.resolve(process.argv[i + 1]) : process.execPath;
  const windows = fs.readFileSync(node).subarray(0, 2).toString('latin1') === 'MZ';
  if (windows && sha256(node) !== PIN.sha256['win-x64']) throw new Error(`${node} is not the official node.exe ${PIN.version} (SHA-256 differs from packaging/node.json).`);

  fs.mkdirSync(OUT, { recursive: true });
  require('../build.js').build({ quiet: true });
  const inputs = await bundle();
  // Next to node.exe on Windows, one folder up from bin/ elsewhere.
  const lic = [path.join(path.dirname(process.execPath), 'LICENSE'), path.join(path.dirname(process.execPath), '..', 'LICENSE')].find(f => fs.existsSync(f));
  if (!lic) throw new Error('LICENSE of Node.js not found next to the node program.');
  fs.writeFileSync(path.join(OUT, 'licenses.txt'), licenses(inputs, fs.readFileSync(lic, 'utf8')));

  let base = node;
  if (windows) { base = path.join(OUT, 'node-branded.exe'); await brandWindowsExe(node, base); }
  const out = path.join(OUT, windows ? 'XploBox.exe' : 'xplobox');
  const config = path.join(OUT, 'sea-config.json');
  fs.writeFileSync(config, JSON.stringify({
    main: path.join(OUT, 'bundle.js'), executable: base, output: out, disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false,
    execArgvExtension: 'none', // NODE_OPTIONS and friends must not change the program
    assets: { ...Object.fromEntries(ASSETS.map(a => [a, at(a)])), 'licenses.txt': path.join(OUT, 'licenses.txt') },
  }, null, 2));
  execFileSync(process.execPath, ['--build-sea', config], { stdio: 'inherit' });
  if (!windows) fs.chmodSync(out, 0o755);
  if (windows) fs.rmSync(base);
  const size = fs.statSync(out).size;
  console.log(`${path.relative(ROOT, out)}: ${(size / 1048576).toFixed(1)} MB, SHA-256 ${sha256(out)}`);
}

main().catch(e => { console.error(`Build failed: ${e.stack || e.message}`); process.exit(1); });
