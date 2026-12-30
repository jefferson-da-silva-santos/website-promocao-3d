/*
 * SEO depois do build. Lê site.json e ajusta a pasta dist/:
 *   - endereço oficial em canonical, Open Graph, JSON-LD, robots, sitemap e llms.txt
 *   - tira dados de exemplo que ficaram sem preencher ([ASSIM] ou PREENCHER)
 *   - um HTML por página, com título, descrição e canonical próprios
 *   - o texto da página dentro do HTML, para buscadores e IAs que não executam JavaScript
 * O texto pré-pronto fica invisível até o React assumir: quem visita vê o site como sempre.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';

const DIST = 'dist';
const site = JSON.parse(await readFile('site.json', 'utf8'));
const SITE = site.url.replace(/\/$/, '');
if (!/^https:\/\/[^/]+\.[^/]+$/.test(SITE)) throw new Error('SEO: confira "url" em site.json.');

const PLACEHOLDER = /\[[A-Z][A-Z_]{2,}\]|PREENCHER/;
const at = (file) => join(DIST, file);
const read = async (file) => (existsSync(at(file)) ? readFile(at(file), 'utf8') : '');
const esc = (s) => s.replace(/&(?!#?\w+;)/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const toOfficial = (s) => s.replaceAll('[URL_DO_SITE]', SITE);

/* Páginas: as de site.json e as geradas por scripts/seo-pages.mjs, quando existir. */
const pages = [...(site.pages ?? [{ path: '/' }])];
if (existsSync('scripts/seo-pages.mjs')) {
  const { default: extra } = await import(new URL('./seo-pages.mjs', import.meta.url));
  pages.push(...(await extra(SITE)));
}

/* ---------- Limpeza ---------- */
const clean = (value) => {
  if (typeof value === 'string') return PLACEHOLDER.test(value) ? undefined : value;
  if (Array.isArray(value)) {
    const list = value.map(clean).filter((v) => v !== undefined);
    return list.length ? list : undefined;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => [k, clean(v)]).filter(([, v]) => v !== undefined);
    const useful = entries.filter(([k]) => k !== '@type');
    if (!useful.length) return undefined;
    /* Horário sem os dias ou coordenada pela metade não servem ao Google. */
    if (value['@type'] === 'OpeningHoursSpecification' && useful.length < Object.keys(value).length - 1) return undefined;
    if (value['@type'] === 'GeoCoordinates' && useful.length < 2) return undefined;
    return Object.fromEntries(entries);
  }
  return value;
};
const ld = (data) => `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;

const cleanDoc = (doc) => {
  let html = toOfficial(doc).replace(/<!--(?:(?!-->)[\s\S])*\[[A-Z_]{5,}\](?:(?!-->)[\s\S])*-->/g, '').replace(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g, (_, json) => {
  const data = clean(JSON.parse(json));
  return data ? ld(data) : '';
  });
  const gsc = site.gscCode;
  if (gsc) {
  const tag = `<meta name="google-site-verification" content="${gsc}" />`;
    html = /<meta name="google-site-verification"/.test(html)
      ? html.replace(/<meta name="google-site-verification"[^>]*>/, tag)
      : html.replace('</head>', `${tag}\n</head>`);
  }
  return html.replace(/\s*<meta name="google-site-verification" content="\[[^"]*"\s*\/?>/, '');
};
let base = cleanDoc(await read('index.html'));
if (site.jsonLd) base = base.replace('</head>', `${site.jsonLd.map((d) => ld(JSON.parse(toOfficial(JSON.stringify(d))))).join('\n')}\n</head>`);

/* ---------- Cabeçalho de cada página ---------- */
const setMeta = (html, attr, name, content) => {
  const tag = `<meta ${attr}="${name}" content="${esc(content)}" />`;
  const found = new RegExp(`<meta\\s+(?:name|property)="${name}"[^>]*>`);
  return found.test(html) ? html.replace(found, () => tag) : html.replace('</head>', () => `${tag}\n</head>`);
};
const pageHtml = (page) => {
  let html = base;
  const canonical = `${SITE}${page.canonical ?? page.path}`;
  html = html.replace(/<link\s+rel="canonical"[^>]*>/, `<link rel="canonical" href="${canonical}" />`);
  html = setMeta(html, 'property', 'og:url', canonical);
  if (page.title) {
    html = html.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${esc(page.title)}</title>`);
    html = setMeta(html, 'property', 'og:title', page.title);
    html = setMeta(html, 'name', 'twitter:title', page.title);
  }
  if (page.description) {
    html = setMeta(html, 'name', 'description', page.description);
    html = setMeta(html, 'property', 'og:description', page.description);
    html = setMeta(html, 'name', 'twitter:description', page.description);
  }
  if (page.image) {
    html = html.replace(/\s*<meta\s+property="og:image:(width|height|alt)"[^>]*>/g, '');
    html = setMeta(html, 'property', 'og:image', page.image);
    html = setMeta(html, 'name', 'twitter:image', page.image);
  }
  if (page.jsonLd) html = html.replace('</head>', () => `${ld(page.jsonLd)}\n</head>`);
  return html;
};
/* Texto invisível até o React assumir; sem JavaScript, aparece. */
const withContent = (html, content) =>
  html
    .replace(/<div id="root">\s*<\/div>/, () => `<div id="root"><div data-pre style="opacity:0">${content}</div></div>`)
    .replace('</head>', '<noscript><style>[data-pre]{opacity:1!important}</style></noscript>\n</head>');

/* ---------- Texto das páginas, lido pelo Chrome ---------- */
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(
  (p) => p && existsSync(p),
);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.woff2': 'font/woff2', '.mp4': 'video/mp4' };
const dump = async (url) => {
  const profile = await mkdtemp(join(tmpdir(), 'seo-'));
  try {
    return await new Promise((resolve) => {
      const child = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--lang=pt-BR', '--accept-lang=pt-BR', '--window-size=1280,2400', `--user-data-dir=${profile}`, '--virtual-time-budget=12000', '--dump-dom', url]);
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
      child.on('error', () => resolve(''));
      child.on('close', () => { clearTimeout(timer); resolve(out); });
    });
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
};
const rootOf = (html) => {
  const start = html.indexOf('<div id="root"');
  if (start < 0) return '';
  const tags = /<\/?div\b[^>]*>/g;
  tags.lastIndex = start;
  let depth = 0;
  let open = 0;
  for (let m; (m = tags.exec(html)); ) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (depth === 1 && !open) open = tags.lastIndex;
    if (depth === 0) return html.slice(open, m.index);
  }
  return '';
};
const lighten = (html) =>
  html
    .replace(/<(script|style|iframe|video|canvas|noscript|svg)\b[\s\S]*?<\/\1>/g, '')
    .replace(/<(source|input|link|meta)\b[^>]*>/g, '')
    .replace(/<img\b[^>]*>/g, (tag) => (/src="(data|blob):/.test(tag) ? '' : tag.replace(/\s(loading|srcset|sizes|fetchpriority)="[^"]*"/g, '').replace('<img', '<img loading="lazy"')))
    .replace(/\s(id|style|data-aos[\w-]*|for|name|aria-controls|aria-labelledby|aria-describedby|autofocus)="[^"]*"/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/https?:\/\/(127\.0\.0\.1|localhost):\d+/g, SITE);

const contents = new Map();
if (site.prerender !== false && CHROME) {
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = [path, `${path}/index.html`].map((p) => join(DIST, p)).find((p) => extname(p) && existsSync(p));
    const body = file ? await readFile(file) : extname(path) ? null : await readFile(at('index.html'));
    res.writeHead(body ? 200 : 404, { 'content-type': TYPES[file ? extname(file) : '.html'] ?? 'application/octet-stream' });
    res.end(body ?? '');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  for (const page of pages.filter((p) => !p.canonical && !p.content && p.prerender !== false)) {
    const html = lighten(rootOf(await dump(`http://127.0.0.1:${port}${page.path}`)));
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text.length > 400 && /<h1/.test(html)) contents.set(page.path, html);
    else console.warn(`SEO: ${page.path} ficou sem texto pré-pronto (${text.length} letras).`);
  }
  server.close();
} else if (site.prerender !== false) console.warn('SEO: Chrome não encontrado; páginas sem texto pré-pronto.');

/* ---------- Arquivos ---------- */
const save = async (file, text) => {
  await mkdir(dirname(at(file)), { recursive: true });
  await writeFile(at(file), text);
};
/* Endereços que só existem na navegação (artigo novo, painel): sem canonical, para não se passarem pela inicial. */
if (!site.keepFallback) await save('app.html', base.replace(/\s*<link\s+rel="canonical"[^>]*>/, '').replace(/\s*<meta\s+property="og:url"[^>]*>/, ''));

for (const page of pages) {
  const file = page.path === '/' ? 'index.html' : page.path.endsWith('/') ? `${page.path.slice(1)}index.html` : `${page.path.slice(1)}.html`;
  const content = page.content ? lighten(page.content) : contents.get(page.path);
  const own = page.path !== '/' && existsSync(at(file)) ? cleanDoc(await read(file)) : '';
  const html = own || pageHtml(page);
  await save(file, content ? withContent(html, content) : html);
}

const today = new Date().toISOString().slice(0, 10);
let sitemap = toOfficial(await read('sitemap.xml'));
if (!site.keepSitemap) {
  const urls = pages.filter((p) => !p.canonical).map((p) => `  <url>\n    <loc>${SITE}${p.path}</loc>\n    <lastmod>${p.lastmod ?? today}</lastmod>\n  </url>`);
  sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}
await save('sitemap.xml', sitemap);

const AI_BOTS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-User', 'Claude-SearchBot', 'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'Applebot', 'Applebot-Extended', 'Bingbot', 'meta-externalagent', 'Amazonbot', 'DuckAssistBot', 'MistralAI-User', 'CCBot'];
const rules = ['Allow: /', ...(site.disallow ?? []).map((p) => `Disallow: ${p}`)].join('\n');
await save('robots.txt', `User-agent: *\n${rules}\n\n${AI_BOTS.map((b) => `User-agent: ${b}`).join('\n')}\n${rules}\n\nSitemap: ${SITE}/sitemap.xml\n`);

const llms = toOfficial(await read('llms.txt'));
if (llms) await save('llms.txt', llms.split('\n').filter((line) => !PLACEHOLDER.test(line)).join('\n'));

/* Sites sem .htaccess próprio: um domínio só, páginas prontas e o resto no app. */
if (!site.keepHtaccess) {
  const [from, to] = SITE.includes('//www.') ? ['^(?!www\\.)(.+)$', 'www.%1'] : ['^www\\.(.+)$', '%1'];
  await save('.htaccess', `Options -MultiViews
RewriteEngine On

# Um endereço só para o Google
RewriteCond %{HTTP_HOST} ${from} [NC]
RewriteRule ^ https://${to}%{REQUEST_URI} [R=301,L]

# Página pronta: /sobre entrega sobre.html sem mudar o endereço
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME}.html -f
RewriteRule ^(.+)$ $1.html [L]

# O resto é navegação do app
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME} !-d
RewriteRule ^ app.html [L]
`);
}
console.log(`SEO: ${pages.length} páginas em ${SITE}, ${contents.size} com texto pré-pronto.`);
