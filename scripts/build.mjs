import { build as esbuild, context } from 'esbuild';
import { build as viteBuild } from 'vite';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const staging = process.argv.includes('--staging');
const dist = resolve(root, staging ? 'dist-staging' : 'dist');
const watch = process.argv.includes('--watch');
// Shared by the background and UI bundles so the UI can detect a stale service worker after a rebuild.
const BUILD_ID = Date.now().toString(36);

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(resolve(root, 'public'), dist, { recursive: true });

if (staging) {
  const file = resolve(dist, 'manifest.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.name = manifest.action.default_title = 'Kairos Wallet • Staging (real funds)';
  writeFileSync(file, JSON.stringify(manifest, null, 2));
}
const flags = { __BUILD_ID__: JSON.stringify(BUILD_ID), __KAIROS_STAGING__: JSON.stringify(staging) };
const common = {
  bundle: true,
  target: 'chrome114',
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  define: {
    'process.env.NODE_DEBUG': 'false',
    'process.env.NODE_ENV': '"production"',
    global: 'globalThis',
    ...flags,
  },
  logLevel: 'info',
};

const entries = [
  {
    entryPoints: [resolve(root, 'src/background/index.ts')],
    outfile: resolve(dist, 'background.js'),
    format: 'esm',
    inject: [resolve(root, 'scripts/buffer-shim.js')],
  },
  { entryPoints: [resolve(root, 'src/content/index.ts')], outfile: resolve(dist, 'content.js'), format: 'iife' },
  { entryPoints: [resolve(root, 'src/inpage/index.ts')], outfile: resolve(dist, 'inpage.js'), format: 'iife' },
];

if (watch) {
  // Chrome keeps an installed MV3 worker running after an on-disk rebuild. Its revision
  // must change even when Vite and esbuild are still in the same watch session.
  let workerRevision;
  const workerPlugin = {
    name: 'wallet-worker-revision',
    setup(build) {
      build.onLoad({ filter: /[/\\]background[/\\]revision\.ts$/ }, () => {
        workerRevision = Date.now().toString(36);
        return { contents: `export const workerRevision = ${JSON.stringify(workerRevision)};` };
      });
      build.onEnd(({ errors }) => {
        if (!errors.length && workerRevision) writeFileSync(resolve(dist, 'worker-revision.txt'), workerRevision);
      });
    },
  };
  for (const e of entries) {
    const plugins = e.outfile === resolve(dist, 'background.js') ? [workerPlugin] : [];
    await (await context({ ...common, ...e, plugins })).watch();
  }
  let revision;
  await viteBuild({
    plugins: [
      {
        name: 'wallet-ui-reload',
        buildStart() {
          revision = Date.now().toString(36);
        },
        transformIndexHtml() {
          return [{ tag: 'meta', attrs: { name: 'wallet-revision', content: revision } }];
        },
        writeBundle() {
          // Publish only after the HTML and all hashed assets have been written.
          writeFileSync(resolve(dist, 'ui-revision.txt'), revision);
          console.log(`Wallet UI rebuilt in ${dist}`);
        },
      },
    ],
    root,
    configFile: resolve(root, 'vite.config.ts'),
    define: { ...flags, __WATCH_UI__: true },
    build: { copyPublicDir: false, outDir: dist, watch: {}, minify: false },
  });
} else {
  await Promise.all(entries.map((e) => esbuild({ ...common, ...e })));
  await viteBuild({
    root,
    configFile: resolve(root, 'vite.config.ts'),
    define: { ...flags, __WATCH_UI__: false },
    build: { copyPublicDir: false, outDir: dist },
    logLevel: 'warn',
  });
  console.log(`Built extension into ${dist}/`);
}
