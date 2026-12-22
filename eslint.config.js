// ESLint (flat config). `npm run lint` checks the server, scripts, tests and the compiled web app.
const ro = (names) => Object.fromEntries(names.split(/\s+/).filter(Boolean).map(n => [n, 'readonly']));

const node = ro(`require module exports __dirname __filename process Buffer console setTimeout setInterval
  clearTimeout clearInterval setImmediate URL URLSearchParams fetch AbortController AbortSignal TextEncoder TextDecoder structuredClone`);
const browser = ro(`window document localStorage sessionStorage navigator location history screen console fetch
  setTimeout setInterval clearTimeout clearInterval requestAnimationFrame cancelAnimationFrame queueMicrotask
  URL URLSearchParams Blob FileReader TextEncoder TextDecoder crypto performance getComputedStyle AbortController
  Event CustomEvent MouseEvent KeyboardEvent HTMLElement Image atob btoa structuredClone WebSocket alert confirm prompt
  matchMedia React ReactDOM DataTransfer ClipboardEvent`);

const rules = {
  'no-undef': 'error',
  'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
  'no-dupe-keys': 'error', 'no-unreachable': 'error', 'no-redeclare': 'error', 'no-self-assign': 'error',
  'no-dupe-else-if': 'error', 'no-duplicate-case': 'error', 'use-isnan': 'error', 'valid-typeof': 'error',
  'no-cond-assign': 'error', 'no-constant-condition': ['warn', { checkLoops: false }],
};

module.exports = [
  { ignores: ['node_modules/**', 'project/**', 'chats/**'] },
  { files: ['*.js', 'lib/**/*.js', 'packaging/*.js', 'test/**/*.js'], languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: node }, rules },
  // page.evaluate() callbacks run in the browser
  { files: ['test/e2e/**/*.js'], languageOptions: { globals: { ...node, ...browser } } },
  { files: ['dist/app.js'], languageOptions: { ecmaVersion: 2024, sourceType: 'script', globals: browser }, rules },
];
