import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_SPECS, SHOWCASE_ORDER, cliHeadlineVersion } from '../packages/catalog/index.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SITE_SRC = join(ROOT, 'site');
const SITE_DIST = join(SITE_SRC, 'dist');
const ASSETS_SRC = join(ROOT, 'assets');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.ico': 'image/x-icon',
};

function orderedSpecs() {
  const byType = new Map(CLI_SPECS.map((c) => [c.type, c]));
  const picked = SHOWCASE_ORDER.map((t) => byType.get(t)).filter(Boolean);
  for (const spec of CLI_SPECS) {
    if (!picked.includes(spec)) picked.push(spec);
  }
  return picked;
}

function buildCatalogPayload() {
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const clis = orderedSpecs().map((spec) => {
    const { version } = cliHeadlineVersion(spec);
    return {
      type: spec.type,
      label: spec.label,
      badgeLabel: spec.badgeLabel || spec.label,
      version,
      theme: spec.theme ?? {
        light: { bg: '#eae5d9', ink: '#575c68' },
        dark: { bg: '#2c303a', ink: '#b8bcc7' },
      },
    };
  });

  return {
    version: rootPkg.version,
    repoUrl: 'https://github.com/leaveWhite9088/harness-bus',
    stats: {
      total: clis.length,
    },
    clis,
  };
}

function extractBadgeIcons(clis) {
  const iconsDir = join(SITE_DIST, 'icons');
  mkdirSync(iconsDir, { recursive: true });
  const innerSvgRe = /<svg\s+x="[^"]*"\s+y="[^"]*"\s+width="[^"]*"\s+height="[^"]*"\s+viewBox="([^"]+)"[^>]*>([\s\S]*?)<\/svg>/;

  for (const cli of clis) {
    for (const mode of ['light', 'dark']) {
      const badgeFile = join(ASSETS_SRC, 'badges', `${cli.type}-${mode}.svg`);
      if (!existsSync(badgeFile)) continue;
      const raw = readFileSync(badgeFile, 'utf8');
      const match = innerSvgRe.exec(raw);
      if (!match) continue;
      const viewBox = match[1];
      const inner = match[2].trim();
      const standalone = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="24" height="24">${inner}</svg>\n`;
      writeFileSync(join(iconsDir, `${cli.type}-${mode}.svg`), standalone, 'utf8');
    }
  }
}

function buildSite() {
  rmSync(SITE_DIST, { recursive: true, force: true });
  mkdirSync(SITE_DIST, { recursive: true });

  const catalog = buildCatalogPayload();
  for (const file of ['index.html', 'styles.css', 'app.mjs']) {
    const src = join(SITE_SRC, file);
    if (!existsSync(src)) throw new Error(`Missing site source file: site/${file}`);
    if (file === 'index.html') {
      const html = readFileSync(src, 'utf8').replace(
        /(<span class="brand-version" id="nav-version">)[^<]*(<\/span>)/,
        `$1v${catalog.version}$2`,
      );
      writeFileSync(join(SITE_DIST, file), html, 'utf8');
    } else {
      cpSync(src, join(SITE_DIST, file));
    }
  }

  cpSync(ASSETS_SRC, join(SITE_DIST, 'assets'), { recursive: true });
  const mediaSrc = join(SITE_SRC, 'media');
  if (existsSync(mediaSrc)) {
    cpSync(mediaSrc, join(SITE_DIST, 'media'), { recursive: true });
  }

  extractBadgeIcons(catalog.clis);
  writeFileSync(join(SITE_DIST, 'catalog.json'), `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  writeFileSync(join(SITE_DIST, '.nojekyll'), '', 'utf8');

  return catalog;
}

function startPreviewServer(port) {
  const distRoot = resolve(SITE_DIST);
  const server = createServer((req, res) => {
    const rawUrl = (req.url || '/').split('?')[0];
    let decoded;
    try {
      decoded = decodeURIComponent(rawUrl);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }

    const relPath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const target = resolve(distRoot, relPath);
    if (target !== distRoot && !target.startsWith(`${distRoot}${process.platform === 'win32' ? '\\' : '/'}`)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const filePath = existsSync(target) && statSync(target).isDirectory() ? join(target, 'index.html') : target;
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const mime = MIME_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream';
    const data = readFileSync(filePath);
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        const start = match[1] ? Number.parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(Number.parseInt(match[2], 10), data.length - 1) : data.length - 1;
        if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && start < data.length) {
          res.writeHead(206, {
            'content-type': mime,
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${data.length}`,
            'content-length': end - start + 1,
            'cache-control': 'no-cache',
          });
          res.end(data.subarray(start, end + 1));
          return;
        }
      }
    }

    res.writeHead(200, {
      'content-type': mime,
      'accept-ranges': 'bytes',
      'content-length': data.length,
      'cache-control': 'no-cache',
    });
    res.end(data);
  });

  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`Harness Bus landing site preview: http://127.0.0.1:${actualPort}/`);
    console.log('Press Ctrl+C to stop.');
  });
}

function parsePort(argv) {
  const flag = argv.find((a) => a.startsWith('--port='));
  if (!flag) return 4173;
  const parsed = Number.parseInt(flag.slice('--port='.length), 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : 4173;
}

const argv = process.argv.slice(2);
const catalog = buildSite();
console.log(
  `Built static landing site to site/dist/ (v${catalog.version}, ${catalog.stats.total} tools synced from packages/catalog/clis.json).`,
);

if (argv.includes('--serve')) {
  startPreviewServer(parsePort(argv));
}
