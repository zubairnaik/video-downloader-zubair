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
let infoActive = 0;
let downloadSlots = []; // timestamps; slots auto-expire so abandoned jobs never lock the server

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
    const r = await fetch(COBALT, { method: 'POST', signal: AbortSignal.timeout(12000),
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

async function normalizeIg(url) {
  if (!/instagram\.com/i.test(url)) return url;
  try {
    const u = new URL(url);
    const m = u.pathname.match(/\/(reel|reels|p|tv)\/([\w-]+)/);
    if (m) return `https://www.instagram.com/${m[1] === 'reels' ? 'reel' : m[1]}/${m[2]}/`;
    // share/short links: follow redirect to the real reel/post link
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' } });
    const m2 = (r.url || '').match(/instagram\.com\/(reel|reels|p|tv)\/([\w-]+)/);
    if (m2) return `https://www.instagram.com/${m2[1] === 'reels' ? 'reel' : m2[1]}/${m2[2]}/`;
  } catch {}
  return url.split('?')[0];
}
async function vercelExtract(url) {
  try {
    const r = await fetch('https://fb-resolver-zubair.vercel.app/api/extract?url=' + encodeURIComponent(url), { signal: AbortSignal.timeout(30000) });
    const j = await r.json();
    if (j.directUrl) return { title: j.title || 'Video', thumbnail: j.thumbnail || '', duration: j.duration || 0, uploader: '', platform: /instagram/.test(url) ? 'instagram' : 'youtube', resolvedUrl: url, directUrl: j.directUrl };
  } catch {}
  return null;
}
async function genericDirect(rawUrl) {
  const url = await normalizeIg(rawUrl);
  if (directCache.has(url)) return directCache.get(url);
  // race both free routes, first success wins (fast)
  const winner = await Promise.race([
    cobaltDirect(url).then(cb => cb ? { ...cb, platform: /instagram/.test(url) ? 'instagram' : /tiktok/.test(url) ? 'tiktok' : 'youtube' } : new Promise(() => {})),
    vercelExtract(url).then(v => v || new Promise(() => {})),
    new Promise(r => setTimeout(() => r(null), 12000)),
  ]);
  if (winner) { directCache.set(url, winner); return winner; }
  // RapidAPI backup (2 credits, only when free routes fail)
  if (process.env.RAPIDAPI_KEY && /instagram\.com|tiktok\.com|facebook\.com/.test(url)) {
    try {
      const host = 'instagram-tiktok-youtube-downloader.p.rapidapi.com';
      const r = await fetch(`https://${host}/fetch?url=${encodeURIComponent(url)}`,
        { headers: { 'x-rapidapi-key': process.env.RAPIDAPI_KEY, 'x-rapidapi-host': host }, signal: AbortSignal.timeout(60000) });
      if (r.ok) {
        const j = await r.json().catch(() => null);
        const urls = [];
        (function walk(v, d) { if (!v || d > 5) return; if (typeof v === 'string') { if (/^https?:\/\//.test(v)) urls.push(v); return; } if (typeof v === 'object') Object.values(v).forEach(x => walk(x, d + 1)); })(j, 0);
        const fileUrl = urls.find(u => /\.mp4|video/.test(u)) || urls[0];
        console.log('[ig] rapidapi fetch urls:', urls.length);
        if (fileUrl) {
          const info = { title: (j && (j.title || j.caption)) || 'Video', thumbnail: urls.find(u => /\.jpg|\.jpeg|\.png|\.webp/.test(u)) || '', duration: 0, uploader: '', platform: /instagram/.test(url) ? 'instagram' : 'tiktok', resolvedUrl: url, directUrl: fileUrl };
          directCache.set(url, info); return info;
        }
      } else console.log('[ig] rapidapi fetch HTTP', r.status);
    } catch (e) { console.log('[ig] rapidapi fetch error', e.name || e.message); }
  }
  return null;
}

// ---- YouTube free route: public Invidious/Piped instances (Render IP is bot-blocked by YouTube) ----
const ytCache = new Map(); // videoId -> {info, videos:[{height,url,size}], audios:[{bitrate,url,size}], at}
function youtubeId(url) {
  try {
    const u = new URL(url);
    if (/youtu\.be$/i.test(u.hostname)) return u.pathname.split('/')[1] || null;
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const m = u.pathname.match(/\/(shorts|live|embed|v)\/([\w-]{6,})/);
    return m ? m[2] : null;
  } catch { return null; }
}
const INVIDIOUS_SEED = ['https://yt.chocolatemoo53.com', 'https://inv.nadeko.net', 'https://invidious.nerdvpn.de', 'https://invidious.tiekoetter.com'];
let invidiousList = INVIDIOUS_SEED, invidiousAt = 0;
async function invidiousInstances() {
  if (Date.now() - invidiousAt < 3600e3) return invidiousList;
  invidiousAt = Date.now();
  try {
    const r = await fetch('https://api.invidious.io/instances.json', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const found = j.filter(([, i]) => i && i.type === 'https' && i.api).map(([, i]) => i.uri.replace(/\/$/, ''));
    invidiousList = [...new Set([...found, ...INVIDIOUS_SEED])];
  } catch {}
  return invidiousList;
}
function ytLog(...a) { console.log('[yt]', ...a); }
// Race instance fetches in parallel; first non-null wins, failures are logged
async function raceFirst(label, bases, fn) {
  const attempts = bases.map(async (base) => {
    const got = await fn(base);
    if (!got) throw new Error('empty');
    ytLog(label, 'OK via', base);
    return got;
  });
  try { return await Promise.any(attempts); } catch { ytLog(label, 'all instances failed'); return null; }
}
async function youtubeViaInvidious(id) {
  return raceFirst('invidious', await invidiousInstances(), async (base) => {
    try {
      const r = await fetch(`${base}/api/v1/videos/${id}`, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) { ytLog('invidious', base, 'HTTP', r.status); return null; }
      const j = await r.json();
      const adapt = j.adaptiveFormats || [];
      const videos = adapt.filter(a => /^video\/mp4/.test(a.type || '') && /avc1/.test(a.type || ''))
        .map(a => ({ height: parseInt(a.qualityLabel) || 0, url: a.url, size: parseInt(a.clen) || 0 }))
        .filter(v => v.height && v.url).sort((x, y) => y.height - x.height);
      const audios = adapt.filter(a => /^audio\/mp4/.test(a.type || ''))
        .map(a => ({ bitrate: parseInt(a.bitrate) || 0, url: a.url, size: parseInt(a.clen) || 0 }))
        .filter(a => a.url).sort((x, y) => y.bitrate - x.bitrate);
      const muxed = (j.formatStreams || []).filter(f => f.url)
        .map(f => ({ height: parseInt(f.qualityLabel) || 360, url: f.url, size: 0, muxed: true }));
      if (!videos.length && !muxed.length) { ytLog('invidious', base, 'no streams'); return null; }
      const thumb = (j.videoThumbnails || []).find(t => t.quality === 'maxres') || (j.videoThumbnails || [])[0];
      return {
        info: { title: j.title || 'YouTube Video', thumbnail: thumb ? thumb.url : '', duration: j.lengthSeconds || 0, uploader: j.author || '', platform: 'youtube' },
        videos: [...videos, ...muxed], audios, at: Date.now(),
      };
    } catch (e) { ytLog('invidious', base, 'error', e.name || e.message); return null; }
  });
}
const PIPED = ['https://api.piped.private.coffee', 'https://pipedapi.ducks.party', 'https://pipedapi.kavin.rocks', 'https://pipedapi.leptons.xyz', 'https://pipedapi-libre.kavin.rocks', 'https://piped-api.privacy.com.de', 'https://api.piped.yt', 'https://pipedapi.adminforge.de', 'https://pipedapi.drgns.space', 'https://pipedapi.owo.si'];
async function youtubeViaPiped(id) {
  return raceFirst('piped', PIPED, async (base) => {
    try {
      const r = await fetch(`${base}/streams/${id}`, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) { ytLog('piped', base, 'HTTP', r.status, (await r.text().catch(() => '')).slice(0, 120)); return null; }
      const j = await r.json();
      const videos = (j.videoStreams || []).filter(v => v.url && /mp4/i.test(v.format || '') && !/av01/i.test(v.codec || ''))
        .map(v => ({ height: parseInt(v.quality) || 0, url: v.url, size: 0, muxed: !v.videoOnly }))
        .filter(v => v.height).sort((x, y) => y.height - x.height);
      const audios = (j.audioStreams || []).filter(a => a.url && /m4a|mp4/i.test(a.format || a.mimeType || ''))
        .map(a => ({ bitrate: a.bitrate || 0, url: a.url, size: 0 })).sort((x, y) => y.bitrate - x.bitrate);
      if (!videos.length) { ytLog('piped', base, 'no streams'); return null; }
      return {
        info: { title: j.title || 'YouTube Video', thumbnail: j.thumbnailUrl || '', duration: j.duration || 0, uploader: j.uploader || '', platform: 'youtube' },
        videos, audios, at: Date.now(),
      };
    } catch (e) { ytLog('piped', base, 'error', e.name || e.message); return null; }
  });
}
// Zubair's own Vercel app (different IP pool than Render); extract.py runs yt-dlp there
async function youtubeViaVercel(url) {
  try {
    const r = await fetch('https://fb-resolver-zubair.vercel.app/api/extract?url=' + encodeURIComponent(url), { signal: AbortSignal.timeout(45000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.directUrl) { ytLog('vercel-extract HTTP', r.status, String(j.error || '').slice(0, 160)); return null; }
    ytLog('vercel-extract OK');
    return {
      info: { title: j.title || 'YouTube Video', thumbnail: j.thumbnail || '', duration: j.duration || 0, uploader: '', platform: 'youtube' },
      videos: [{ height: 720, url: j.directUrl, size: 0, muxed: !j.audioUrl }],
      audios: j.audioUrl ? [{ bitrate: 0, url: j.audioUrl, size: 0 }] : [],
      at: Date.now(),
    };
  } catch (e) { ytLog('vercel-extract error', e.name || e.message); return null; }
}
async function youtubeResolve(url) {
  const id = youtubeId(url);
  if (!id) return null;
  const hit = ytCache.get(id);
  if (hit && Date.now() - hit.at < 1800e3) return hit;
  const got = (await youtubeViaInvidious(id)) || (await youtubeViaPiped(id)) || (await youtubeViaVercel(url));
  if (got) { ytCache.set(id, got); if (ytCache.size > 50) ytCache.delete(ytCache.keys().next().value); }
  else ytLog('youtubeResolve: all free routes failed for', id, '(yt-dlp fallback next)');
  return got;
}
// ---- RapidAPI route (key in Render env RAPIDAPI_KEY; free plan credits are precious) ----
// "Auto download all in one" by coder2077: POST /youtube/download = 15 credits, merged file.
// Info uses free oEmbed (0 credits); RapidAPI is only spent on the actual download.
const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY || '';
const RAPIDAPI_HOST = 'instagram-tiktok-youtube-downloader.p.rapidapi.com';
async function youtubeOEmbed(url) {
  const id = youtubeId(url);
  try {
    const r = await fetch('https://www.youtube.com/oembed?url=' + encodeURIComponent(url) + '&format=json',
      { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) { ytLog('oembed HTTP', r.status); return null; }
    const j = await r.json();
    if (!j.title) return null;
    return {
      title: j.title,
      thumbnail: id ? `https://i.ytimg.com/vi/${id}/hq720.jpg` : (j.thumbnail_url || ''),
      duration: 0, // oEmbed has no duration; frontend hides it when 0
      uploader: j.author_name || '',
      platform: 'youtube',
    };
  } catch (e) { ytLog('oembed error', e.name || e.message); return null; }
}
// [rapidapi-parse-start] find a file URL in an unknown JSON shape
function rapidApiFindUrl(j, depth) {
  if (!j || typeof j !== 'object' || depth > 4) return null;
  const strong = ['download_url', 'downloadUrl', 'file_url', 'fileUrl', 'direct_url', 'directUrl'];
  for (const k of strong) if (typeof j[k] === 'string' && /^https?:\/\//.test(j[k])) return j[k];
  for (const v of Object.values(j)) {
    const got = rapidApiFindUrl(v, depth + 1);
    if (got) return got;
  }
  for (const k of ['url', 'link']) {
    const v = j[k];
    if (typeof v === 'string' && /^https?:\/\//.test(v) && !/youtube\.com\/(watch|shorts)|youtu\.be\//.test(v)) return v;
  }
  return null;
}
// [rapidapi-parse-end]
const RAPIDAPI_QUALITY = { best: '1080p', '720': '720p', '480': '480p', audio: 'mp3' };
async function rapidApiDownload(url, q) {
  const quality = RAPIDAPI_QUALITY[q] || '720p';
  const bodies = [{ url, quality }, { url, format: quality }]; // 2nd only on 422 (not billed)
  for (let i = 0; i < bodies.length; i++) {
    let r;
    try {
      r = await fetch(`https://${RAPIDAPI_HOST}/youtube/download`, {
        method: 'POST', signal: AbortSignal.timeout(240000),
        headers: { 'Content-Type': 'application/json', 'x-rapidapi-key': RAPIDAPI_KEY, 'x-rapidapi-host': RAPIDAPI_HOST },
        body: JSON.stringify(bodies[i]),
      });
    } catch (e) { ytLog('rapidapi download error', e.name || e.message); return null; }
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (r.status === 429) { ytLog('rapidapi HTTP 429 (quota/rate limit) — falling back to free chain'); return null; }
    if (r.status === 422 && i === 0) { ytLog('rapidapi HTTP 422 param error, retrying with format field'); continue; }
    if (!r.ok) { ytLog('rapidapi HTTP', r.status, (await r.text().catch(() => '')).slice(0, 160)); return null; }
    if (/video\/|audio\/|application\/octet-stream/.test(ct)) {
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length || buf.length > MAX_BYTES) { ytLog('rapidapi binary size bad', buf.length); return null; }
      ytLog('rapidapi OK binary', buf.length, 'bytes', ct);
      return { buffer: buf, contentType: ct.split(';')[0] };
    }
    const j = await r.json().catch(() => null);
    const fileUrl = rapidApiFindUrl(j, 0);
    if (!fileUrl) {
      ytLog('rapidapi JSON without file url; keys:', j ? Object.keys(j).join(',') : 'unparseable',
        j && j.data && typeof j.data === 'object' ? '| data keys: ' + Object.keys(j.data).join(',') : '');
      return null;
    }
    ytLog('rapidapi OK file url for quality', quality);
    return { fileUrl };
  }
  return null;
}

// Second free API (same RapidAPI key): YouTube Info & Download, 500 units/day, MP4 = 4 units (~125/day)
const RAPID2_HOST = 'youtube-info-download-api.p.rapidapi.com';
const RAPID2_FORMAT = { best: '1080', '720': '720', '480': '480', audio: 'mp3' };
async function rapid2Download(url, q) {
  const format = RAPID2_FORMAT[q] || '720';
  const headers = { 'x-rapidapi-key': RAPIDAPI_KEY, 'x-rapidapi-host': RAPID2_HOST };
  try {
    const start = await fetch(`https://${RAPID2_HOST}/ajax/download.php?url=${encodeURIComponent(url)}&format=${format}`,
      { headers, signal: AbortSignal.timeout(60000) });
    if (!start.ok) { ytLog('rapid2 HTTP', start.status, (await start.text().catch(() => '')).slice(0, 160)); return null; }
    const j = await start.json().catch(() => null);
    if (!j || !j.success || !j.id) { ytLog('rapid2 start failed; keys:', j ? Object.keys(j).join(',') : 'unparseable'); return null; }
    const progressUrl = j.progress_url || `https://${RAPID2_HOST}/api/progress?id=${encodeURIComponent(j.id)}`;
    for (let i = 0; i < 90; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const pr = await fetch(progressUrl, { headers, signal: AbortSignal.timeout(30000) }).catch(() => null);
      if (!pr || !pr.ok) continue;
      const pj = await pr.json().catch(() => null);
      if (!pj) continue;
      if (pj.success === 1 && pj.download_url) { ytLog('rapid2 OK file url for format', format); return { fileUrl: pj.download_url }; }
      if (pj.success === 0 && pj.progress >= 1000) { ytLog('rapid2 job failed'); return null; }
    }
    ytLog('rapid2 progress timeout');
    return null;
  } catch (e) { ytLog('rapid2 error', e.name || e.message); return null; }
}

// PO token from Zubair's own bgutil server (pot-zubair), fetched by Node and passed to yt-dlp manually
let potCache = null;
async function youtubeYtdlpArgs() {
  const base = 'youtube:player_client=visionos,web_safari,android_vr';
  try {
    if (!potCache || Date.now() > potCache.expiresAt - 300e3) {
      const r = await fetch('https://pot-zubair.onrender.com/get_pot', {
        method: 'POST', signal: AbortSignal.timeout(60000),
        headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const j = await r.json();
      if (j.poToken && j.contentBinding) {
        potCache = { token: j.poToken, binding: j.contentBinding, expiresAt: Date.parse(j.expiresAt) || (Date.now() + 3600e3) };
        ytLog('PO token fetched, expires', j.expiresAt);
      } else ytLog('PO token response missing fields');
    }
    if (potCache) return ['--extractor-args', `${base};po_token=web_safari.gvs+${potCache.token};visitor_data=${potCache.binding}`];
  } catch (e) { ytLog('PO token fetch failed', e.name || e.message); }
  return ['--extractor-args', base];
}
// googlevideo throttles single connections; parallel range chunks are far faster
async function downloadChunked(url, outFile, knownSize) {
  let total = knownSize || 0;
  if (!total) {
    const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
    total = parseInt(head.headers.get('content-length')) || 0;
  }
  if (!total) { // fallback: plain stream
    const r = await fetch(url, { signal: AbortSignal.timeout(600000) });
    if (!r.ok || !r.body) throw new Error('download failed');
    const { Readable } = require('stream');
    const { pipeline } = require('stream/promises');
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(outFile));
    return fs.statSync(outFile).size;
  }
  if (total > MAX_BYTES) throw new Error('too big');
  const CHUNK = 4 * 1024 * 1024, parts = Math.ceil(total / CHUNK);
  const fd = fs.openSync(outFile, 'w');
  try {
    let next = 0;
    async function worker() {
      while (next < parts) {
        const i = next++, start = i * CHUNK, end = Math.min(start + CHUNK - 1, total - 1);
        let buf = null;
        for (let attempt = 0; attempt < 3 && !buf; attempt++) {
          try {
            const r = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(60000) });
            if (r.status !== 206 && r.status !== 200) continue;
            const b = Buffer.from(await r.arrayBuffer());
            if (b.length === end - start + 1) buf = b;
          } catch {}
        }
        if (!buf) throw new Error('chunk failed');
        fs.writeSync(fd, buf, 0, buf.length, start);
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, parts) }, worker));
  } finally { fs.closeSync(fd); }
  return total;
}
function runFfmpegMux(videoUrl, audioUrl, outFile, timeoutMs) {
  return new Promise((resolve) => {
    const args = ['-y', '-loglevel', 'error', '-i', videoUrl];
    if (audioUrl) args.push('-i', audioUrl, '-map', '0:v:0', '-map', '1:a:0');
    args.push('-c', 'copy', '-movflags', '+faststart', outFile);
    const p = spawn(process.env.FFMPEG_BIN || 'ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(timer); resolve({ code: -1, err: String(e) }); });
    p.on('close', code => { clearTimeout(timer); resolve({ code, err }); });
  });
}

async function handleInfo(req, res) {
  let body = '';
  req.on('data', d => { body += d; if (body.length > 10000) req.destroy(); });
  req.on('end', async () => {
    let url;
    try { url = JSON.parse(body).url; } catch { return sendJson(res, 400, { error: 'Link sahi nahi hai.' }); }
    if (!validUrl(url)) return sendJson(res, 400, { error: 'Sirf YouTube, Facebook, Instagram ya TikTok ka public link paste karo.' });
    if (infoCache.has(url)) return sendJson(res, 200, infoCache.get(url));
    if (infoActive >= 10) return sendJson(res, 429, { error: 'Server is busy. Please try again in a moment.' });
    infoActive++;
    try {
      if (/facebook\.com|fb\.watch/.test(url)) {
        const fb = await facebookDirect(url);
        if (fb) { const { directUrl, ...pub } = fb; infoCache.set(url, pub); return sendJson(res, 200, pub); }
      }
      if (/instagram\.com|tiktok\.com/.test(url)) {
        const gd = await genericDirect(url);
        if (gd) { const { directUrl, ...pub } = gd; infoCache.set(url, pub); return sendJson(res, 200, pub); }
      }
      if (/youtube\.com|youtu\.be/.test(url)) {
        if (RAPIDAPI_KEY) { // info via free oEmbed, save RapidAPI credits for download
          const oe = await youtubeOEmbed(url);
          if (oe) { const pub = { ...oe, resolvedUrl: url }; infoCache.set(url, pub); return sendJson(res, 200, pub); }
        }
        const yt = await youtubeResolve(url);
        if (yt) { const pub = { ...yt.info, resolvedUrl: url }; infoCache.set(url, pub); return sendJson(res, 200, pub); }
      }
      url = await resolveUrl(url);
      const ytArgs = /youtube\.com|youtu\.be/.test(url) ? await youtubeYtdlpArgs() : [];
      const r = await runYtdlp(['-J', '--no-playlist', '--no-warnings', '--socket-timeout', '10', ...ytArgs, url], 90000);
      if (r.code !== 0) { ytLog('yt-dlp info failed:', String(r.err).slice(-300)); return sendJson(res, 422, { error: friendlyError(r.err) }); }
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
    finally { infoActive--; }
  });
}

const FORMATS = {
  best: 'bv*[vcodec^=avc1][height<=1080]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/b',
  '720': 'bv*[vcodec^=avc1][height<=720]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/b',
  '480': 'bv*[vcodec^=avc1][height<=480]+ba[ext=m4a]/bv*[height<=480]+ba/b[height<=480]/b',
  audio: 'ba[ext=m4a]/ba/b',
};

async function handleDownload(req, res, query) {
  let url = query.get('url') || '';
  const q = FORMATS[query.get('q')] ? query.get('q') : 'best';
  if (!validUrl(url)) return sendJson(res, 400, { error: 'Sirf YouTube, Facebook, Instagram ya TikTok ka public link paste karo.' });
  downloadSlots = downloadSlots.filter(t => Date.now() - t < 3 * 60 * 1000);
  if (downloadSlots.length >= 6) return sendJson(res, 429, { error: 'Server is busy. Please try again in a moment.' });
  const slot = Date.now(); downloadSlots.push(slot);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-'));
  let cleaned = false;
  const cleanup = () => { if (cleaned) return; cleaned = true; downloadSlots = downloadSlots.filter(t => t !== slot); fs.rm(dir, { recursive: true, force: true }, () => {}); };
  try {
    if (/(facebook\.com|fb\.watch|instagram\.com|tiktok\.com)/.test(url) && q !== 'audio') {
      const fb = /facebook\.com|fb\.watch/.test(url) ? await facebookDirect(url) : await genericDirect(url);
      if (fb) {
        const vr = await fetch(fb.directUrl, { signal: AbortSignal.timeout(120000) });
        if (vr.ok && vr.body) {
          const ct = (vr.headers.get('content-type') || 'video/mp4').split(';')[0];
          const ext = ct.includes('webp') ? 'webp' : ct.includes('jpeg') || ct.includes('jpg') ? 'jpg' : ct.includes('png') ? 'png' : 'mp4';
          const fname = (fb.platform || 'video') + (ext === 'mp4' ? '-video.mp4' : '-photo.' + ext);
          res.writeHead(200, { 'Content-Type': ct, 'Content-Disposition': `attachment; filename="${fname}"`, ...(vr.headers.get('content-length') ? { 'Content-Length': vr.headers.get('content-length') } : {}) });
          const { Readable } = require('stream');
          Readable.fromWeb(vr.body).pipe(res);
          res.on('close', cleanup);
          return;
        }
      }
    }
    if (/youtube\.com|youtu\.be/.test(url)) {
      if (RAPIDAPI_KEY) {
        const rapid = (await rapid2Download(url, q)) || (await rapidApiDownload(url, q)); // daily-units API first, monthly-credits API as backup
        if (rapid) {
          const title = (infoCache.get(url) || {}).title || ((await youtubeOEmbed(url)) || {}).title || 'youtube-video';
          const safeName = title.replace(/[^\w.\- ]+/g, '').trim().slice(0, 60) || 'youtube-video';
          const ext = q === 'audio' ? 'mp3' : 'mp4';
          const outFile = path.join(dir, 'rapid.' + ext);
          let size = 0;
          if (rapid.fileUrl) { // stream straight through: user download starts immediately, no save-then-send wait
            try {
              const fr = await fetch(rapid.fileUrl, { signal: AbortSignal.timeout(300000) });
              if (fr.ok && fr.body) {
                const len = Number(fr.headers.get('content-length')) || 0;
                if (!len || len <= MAX_BYTES) {
                  res.writeHead(200, {
                    'Content-Type': rapid.contentType || fr.headers.get('content-type') || (q === 'audio' ? 'audio/mpeg' : 'video/mp4'),
                    ...(len ? { 'Content-Length': len } : {}),
                    'Content-Disposition': `attachment; filename="${safeName}.${ext}"`,
                  });
                  const { Readable } = require('stream');
                  const src = Readable.fromWeb(fr.body);
                  src.pipe(res);
                  src.on('error', () => res.destroy());
                  res.on('close', cleanup);
                  return;
                }
              } else ytLog('rapidapi file HTTP', fr.status, '— falling back to free chain');
            } catch (e) { ytLog('rapidapi stream failed', e.name || e.message, '— falling back to free chain'); }
          }
          try {
            if (rapid.buffer) { fs.writeFileSync(outFile, rapid.buffer); size = rapid.buffer.length; }
          } catch (e) { ytLog('rapidapi file fetch failed', e.name || e.message, '— falling back to free chain'); }
          if (size && size <= MAX_BYTES && fs.existsSync(outFile)) {
            res.writeHead(200, {
              'Content-Type': rapid.contentType || (q === 'audio' ? 'audio/mpeg' : 'video/mp4'),
              'Content-Length': size,
              'Content-Disposition': `attachment; filename="${safeName}.${ext}"`,
            });
            const stream = fs.createReadStream(outFile);
            stream.pipe(res);
            stream.on('close', cleanup);
            res.on('close', () => stream.destroy());
            return;
          }
        }
      }
      const yt = await youtubeResolve(url);
      if (yt) {
        const safeName = (yt.info.title || 'youtube-video').replace(/[^\w.\- ]+/g, '').trim().slice(0, 60) || 'youtube-video';
        if (q === 'audio' && yt.audios.length) {
          const audioFile = path.join(dir, 'audio.m4a');
          try {
            const size = await downloadChunked(yt.audios[0].url, audioFile, yt.audios[0].size);
            res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': size, 'Content-Disposition': `attachment; filename="${safeName}.m4a"` });
            const stream = fs.createReadStream(audioFile);
            stream.pipe(res);
            stream.on('close', cleanup);
            res.on('close', () => stream.destroy());
            return;
          } catch {}
        } else if (q !== 'audio') {
          const cap = q === 'best' ? 1080 : parseInt(q);
          let pick = yt.videos.find(v => v.height <= cap) || yt.videos[yt.videos.length - 1];
          while (pick && pick.size && yt.audios[0] && pick.size + yt.audios[0].size > MAX_BYTES) {
            const lower = yt.videos.filter(v => v.height < pick.height);
            if (!lower.length) break;
            pick = lower[0];
          }
          if (pick && !(pick.size && pick.size > MAX_BYTES)) {
            const outFile = path.join(dir, 'video.mp4');
            const vFile = path.join(dir, 'v.mp4'), aFile = path.join(dir, 'a.m4a');
            let mux = { code: -1 };
            try {
              const jobs = [downloadChunked(pick.url, vFile, pick.size)];
              if (!pick.muxed && yt.audios[0]) jobs.push(downloadChunked(yt.audios[0].url, aFile, yt.audios[0].size));
              await Promise.all(jobs);
              mux = await runFfmpegMux(vFile, (!pick.muxed && yt.audios[0]) ? aFile : null, outFile, 5 * 60 * 1000);
            } catch {}
            if (mux.code === 0 && fs.existsSync(outFile)) {
              const size = fs.statSync(outFile).size;
              if (size > MAX_BYTES) { cleanup(); return sendJson(res, 413, { error: 'Video bohat bari hai (300 MB se zyada). Choti quality choose karo.' }); }
              res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': size, 'Content-Disposition': `attachment; filename="${safeName}.mp4"` });
              const stream = fs.createReadStream(outFile);
              stream.pipe(res);
              stream.on('close', cleanup);
              res.on('close', () => stream.destroy());
              return;
            }
          }
        }
      }
    }
    url = await resolveUrl(url);
    const ytArgs = /youtube\.com|youtu\.be/.test(url) ? await youtubeYtdlpArgs() : [];
    const args = ['-f', FORMATS[q], '--no-playlist', '--no-warnings', '--socket-timeout', '15', '-N', '8', '--retries', '3',
      '--max-filesize', '300M', '-o', path.join(dir, '%(title).60s.%(ext)s'), ...ytArgs];
    if (q !== 'audio') args.push('--merge-output-format', 'mp4');
    args.push(url);
    const r = await runYtdlp(args, 10 * 60 * 1000);
    const files = fs.readdirSync(dir).filter(f => !f.endsWith('.part'));
    if (r.code !== 0 || !files.length) { ytLog('yt-dlp download failed:', String(r.err).slice(-300)); cleanup(); return sendJson(res, 422, { error: friendlyError(r.err) }); }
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
