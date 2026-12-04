import { build } from 'esbuild';
import { mkdir, rm, cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const DIST = path.join(ROOT, 'dist');
const OUT_WEB = path.join(DIST, 'web');

await rm(OUT_WEB, { recursive: true, force: true });
await mkdir(OUT_WEB, { recursive: true });

for (const item of ['index.html', 'styles.css', 'manifest.webmanifest', 'sw.js', 'assets']) {
  await cp(path.join(WEB, item), path.join(OUT_WEB, item), { recursive: true });
}

await build({
  entryPoints: [path.join(WEB, 'src', 'app.js')],
  outfile: path.join(OUT_WEB, 'app.bundle.js'),
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['chrome80', 'edge80', 'firefox78', 'safari14'],
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'info',
});

// Also emit a 100% self-contained single-file build (works from file://? note:
// WebCrypto needs secure context -> HTTPS/CDN or native shell, so keep icons/CSS/JS inlined).
let html = await readFile(path.join(WEB, 'index.html'), 'utf8');
const css = await readFile(path.join(WEB, 'styles.css'), 'utf8');
const js = (await readFile(path.join(OUT_WEB, 'app.bundle.js'), 'utf8')).replace(/<\/script/gi, '<\\/script');
const icon192 = (await readFile(path.join(WEB, 'assets', 'icon-192.png'))).toString('base64');
const favicon = (await readFile(path.join(WEB, 'assets', 'favicon.png'))).toString('base64');

html = html
  .replace(/<link rel="manifest"[^>]*>\s*/g, '')
  .replace('href="assets/favicon.png"', `href="data:image/png;base64,${favicon}"`)
  .replace('href="assets/icon-192.png"', `href="data:image/png;base64,${icon192}"`)
  .replace(/src="assets\/icon-192\.png"/g, `src="data:image/png;base64,${icon192}"`)
  .replace('<link rel="stylesheet" href="styles.css" />', () => `<style>\n${css}\n</style>`)
  .replace('<script type="module" src="app.bundle.js"></script>', () => `<script type="module">\n${js}\n</script>`);

await writeFile(path.join(DIST, 'LiteChat.html'), html);
await writeFile(path.join(ROOT, 'index.html'), html);
console.log('Built dist/web/ + dist/LiteChat.html + root index.html');
