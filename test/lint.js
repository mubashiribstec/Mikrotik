// npm run lint — ESLint over the server, scripts, tests and the compiled web app (dist/app.js).
// Errors fail; warnings are printed.
const path = require('path');
const { ESLint } = require('eslint');

(async () => {
  const root = path.join(__dirname, '..');
  await require('../build.js').ensureBuilt();
  const eslint = new ESLint({ cwd: root });
  const results = await eslint.lintFiles(['*.js', 'lib/**/*.js', 'packaging/*.js', 'test/**/*.js', 'dist/app.js']);
  const formatter = await eslint.loadFormatter('stylish');
  const text = formatter.format(results);
  if (text) console.log(text);
  const errors = results.reduce((n, r) => n + r.errorCount, 0);
  const warnings = results.reduce((n, r) => n + r.warningCount, 0);
  console.log(`${results.length} files: ${errors} errors, ${warnings} warnings`);
  process.exit(errors ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
