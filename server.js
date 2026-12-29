// Video Downloader — Developed by Zubair
// Standalone Node server (koi npm dependency nahi). yt-dlp + ffmpeg chahiye.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const YTDLP = process.env.YTDLP_BIN || 'yt-dlp';
const MAX_BYTES = 300 * 1024 * 1024; // 300 MB cap
const ALLOWED = /(^|\.)(youtube\.com|youtu\.be|facebook\.com|fb\.watch|instagram\.com|tiktok\.com)$/i;
let active = 0;

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function validUrl(u) {
  try {
    const url = new URL(u);
    return (url.protocol === 'http:' || url.protocol === 'https:') && ALLOWED.test(url.hostname);
  } catch { return false; }
}

function friendlyError(stderr) {
  const s = (stderr || '').toLowerCase();
  if (/private|login|log in|sign in|cookies|age|restricted|not available|unavailable/.test(s))
    return 'Ye video public nahi hai ya login mang rahi hai. Sirf public video ka link paste karo.';
  if (/unsupported url|no video/.test(s))
    return 'Is link mein video nahi mili. Sahi video wala link paste karo.';
  if (/timed out|timeout|network|connection/.test(s))
    return 'Network slow hai, dobara try karo.';
  return 'Video nahi mil saki. Link check karke dobara try karo.';
}

function runYtdlp(args, timeoutMs) {
  return new Promise((resolve) => {
    try { if (require('fs').existsSync('/etc/secrets/cookies.txt')) args = ['--cookies', '/etc/secrets/cookies.txt', ...args]; } catch {}
    const p = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); }, timeoutMs);
    p.stdout.on('data', d => { out += d; if (out.length > 20 * 1024 * 1024) p.kill('SIGKILL'); });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: String(e) }); });
    p.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

const infoCache = new Map();
async function resolveUrl(url) {
  // Facebook share/v link ko reel link mein badlo (app wala rasta)
  if (!/facebook\.com\/share\//i.test(url)) return url;
  try {
    const rr = await fetch('https://fb-resolver-zubair.vercel.app/api/resolve?url=' + encodeURIComponent(url), { signal: AbortSignal.timeout(10000) });
    const jj = await rr.json();
    if (jj.final && /facebook\.com\/(reel|watch|videos)/.test(jj.final)) return jj.final.split('?')[0];
  } catch {}
  try {
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) [FBAN/FB4A;FBAV/450.0.0.0.0;]' } });
    if (r.url && /facebook\.com\/(reel|watch|videos)/.test(r.url)) return r.url.split('?')[0];
  } catch {}
  return url;
}

const directCache = new Map();
const COBALT = process.env.COBALT_URL || 'https://cobalt-zubair.onrender.com/';
async function cobaltDirect(url) {
  try {
    const r = await fetch(COBALT, { method: 'POST', signal: AbortSignal.timeout(25000),
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, videoQuality: '720' }) });
    const j = await r.json();
    if (j && j.url && (j.status === 'redirect' || j.status === 'tunnel'))
      return { title: 'Video', thumbnail: '', duration: 0, uploader: '', platform: 'facebook', resolvedUrl: url, directUrl: j.url };
  } catch {}
  return null;
}
async function facebookDirect(url) {
  url = await resolveUrl(url);
  const cb = await cobaltDirect(url);
  if (cb) { directCache.set(url, cb); return cb; }
  if (directCache.has(url)) return directCache.get(url);
  const id = (url.match(/(?:reel|videos|watch\/?\?v=)\/?(\d+)/) || [])[1];
  const targets = id ? [`https://www.facebook.com/watch/?v=${id}`, `https://m.facebook.com/reel/${id}/`] : [url];
  for (const t of targets) {
    try {
      const r = await fetch(t, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' } });
      const html = await r.text();
      const pick = (p) => { const m = html.match(new RegExp(`property="og:${p}" content="([^"]+)"`)); return m ? m[1].replace(/&amp;/g, '&') : ''; };
      const video = pick('video');
      if (video) {
        const info = { title: pick('title') || 'Facebook Video', thumbnail: pick('image'), duration: 0, uploader: '', platform: 'facebook', resolvedUrl: url, directUrl: video };
        directCache.set(url, info); return info;
      }
    } catch {}
  }
  return null;
}

async function genericDirect(url) {
  if (directCache.has(url)) return directCache.get(url);
  const cb = await cobaltDirect(url);
  if (cb) { cb.platform = /instagram/.test(url) ? 'instagram' : /tiktok/.test(url) ? 'tiktok' : 'youtube'; directCache.set(url, cb); return cb; }
  try {
    const r = await fetch('https://fb-resolver-zubair.vercel.app/api/extract?url=' + encodeURIComponent(url), { signal: AbortSignal.timeout(30000) });
    const j = await r.json();
    if (j.directUrl) {
      const info = { title: j.title || 'Video', thumbnail: j.thumbnail || '', duration: j.duration || 0, uploader: '', platform: /instagram/.test(url) ? 'instagram' : 'youtube', resolvedUrl: url, directUrl: j.directUrl };
      directCache.set(url, info); return info;
    }
  } catch {}
  return null;
}

async function handleInfo(req, res) {
  let body = '';
  req.on('data', d => { body += d; if (body.length > 10000) req.destroy(); });
  req.on('end', async () => {
    let url;
    try { url = JSON.parse(body).url; } catch { return sendJson(res, 400, { error: 'Link sahi nahi hai.' }); }
    if (!validUrl(url)) return sendJson(res, 400, { error: 'Sirf YouTube, Facebook, Instagram ya TikTok ka public link paste karo.' });
    if (infoCache.has(url)) return sendJson(res, 200, infoCache.get(url));
    if (active >= 3) return sendJson(res, 429, { error: 'Server busy hai, thodi der baad try karo.' });
    active++;
    try {
      if (/facebook\.com|fb\.watch/.test(url)) {
        const fb = await facebookDirect(url);
        if (fb) { const { directUrl, ...pub } = fb; infoCache.set(url, pub); return sendJson(res, 200, pub); }
      }
      if (/instagram\.com|tiktok\.com|youtube\.com|youtu\.be/.test(url)) {
        const gd = await genericDirect(url);
        if (gd) { const { directUrl, ...pub } = gd; infoCache.set(url, pub); return sendJson(res, 200, pub); }
      }
      url = await resolveUrl(url);
      const r = await runYtdlp(['-J', '--no-playlist', '--no-warnings', '--socket-timeout', '10', url], 45000);
      if (r.code !== 0) return sendJson(res, 422, { error: friendlyError(r.err) });
      const j = JSON.parse(r.out);
      const info = {
        title: j.title || 'Video',
        thumbnail: j.thumbnail || '',
        duration: j.duration || 0,
        uploader: j.uploader || j.channel || '',
        platform: (j.extractor_key || '').toLowerCase(),
        resolvedUrl: url,
      };
      infoCache.set(url, info); if (infoCache.size > 100) infoCache.delete(infoCache.keys().next().value);
      sendJson(res, 200, info);
    } catch { sendJson(res, 500, { error: 'Video nahi mil saki. Dobara try karo.' }); }
    finally { active--; }
  });
}

const FORMATS = {
  best: 'bv*[height<=1080]+ba/b[height<=1080]/b',
  '720': 'bv*[height<=720]+ba/b[height<=720]/b',
  '480': 'bv*[height<=480]+ba/b[height<=480]/b',
  audio: 'ba/b',
};

async function handleDownload(req, res, query) {
  let url = query.get('url') || '';
  const q = FORMATS[query.get('q')] ? query.get('q') : 'best';
  if (!validUrl(url)) return sendJson(res, 400, { error: 'Sirf YouTube, Facebook, Instagram ya TikTok ka public link paste karo.' });
  if (active >= 2) return sendJson(res, 429, { error: 'Server busy hai, thodi der baad try karo.' });
  active++;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-'));
  const cleanup = () => { active--; fs.rm(dir, { recursive: true, force: true }, () => {}); };
  try {
    if (/(facebook\.com|fb\.watch|instagram\.com|tiktok\.com|youtube\.com|youtu\.be)/.test(url) && q !== 'audio') {
      const fb = /facebook\.com|fb\.watch/.test(url) ? await facebookDirect(url) : await genericDirect(url);
      if (fb) {
        const vr = await fetch(fb.directUrl, { signal: AbortSignal.timeout(120000) });
        if (vr.ok && vr.body) {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Disposition': 'attachment; filename="facebook-video.mp4"', ...(vr.headers.get('content-length') ? { 'Content-Length': vr.headers.get('content-length') } : {}) });
          const { Readable } = require('stream');
          Readable.fromWeb(vr.body).pipe(res);
          res.on('close', () => { active--; });
          return;
        }
      }
    }
    url = await resolveUrl(url);
    const args = ['-f', FORMATS[q], '--no-playlist', '--no-warnings', '--socket-timeout', '15', '-N', '8', '--retries', '3',
      '--max-filesize', '300M', '-o', path.join(dir, '%(title).60s.%(ext)s')];
    if (q !== 'audio') args.push('--merge-output-format', 'mp4');
    args.push(url);
    const r = await runYtdlp(args, 10 * 60 * 1000);
    const files = fs.readdirSync(dir).filter(f => !f.endsWith('.part'));
    if (r.code !== 0 || !files.length) { cleanup(); return sendJson(res, 422, { error: friendlyError(r.err) }); }
    const file = path.join(dir, files[0]);
    const size = fs.statSync(file).size;
    if (size > MAX_BYTES) { cleanup(); return sendJson(res, 413, { error: 'Video bohat bari hai (300 MB se zyada). Choti quality choose karo.' }); }
    const name = files[0].replace(/[^\w.\- ]+/g, '').trim() || 'video.mp4';
    res.writeHead(200, {
      'Content-Type': q === 'audio' ? 'audio/mpeg' : 'video/mp4',
      'Content-Length': size,
      'Content-Disposition': `attachment; filename="${name}"`,
    });
    const stream = fs.createReadStream(file);
    stream.pipe(res);
    stream.on('close', cleanup);
    res.on('close', () => stream.destroy());
  } catch { cleanup(); if (!res.headersSent) sendJson(res, 500, { error: 'Download fail ho gaya. Dobara try karo.' }); }
}

const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(indexHtml);
  }
  if (u.pathname === '/health') return sendJson(res, 200, { ok: true });
  if (u.pathname === '/api/info' && req.method === 'POST') return handleInfo(req, res);
  if (u.pathname === '/api/download' && req.method === 'GET') return handleDownload(req, res, u.searchParams);
  sendJson(res, 404, { error: 'Page nahi mila.' });
});

server.listen(PORT, '0.0.0.0', () => console.log(`Video Downloader chal raha hai port ${PORT} par`));
