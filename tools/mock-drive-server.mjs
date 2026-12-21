// 개발·테스트용 Google Drive REST v3 흉내 서버 (이 앱이 쓰는 엔드포인트만).
// 사용: node tools/mock-drive-server.mjs [port]
// 브라우저에서 localStorage['cfg.driveApi']='http://localhost:4180', localStorage['cfg.testToken']='test' 로 연결.
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

const port = Number(process.argv[2] ?? 4180);
const files = new Map();
let clock = Date.parse('2026-12-21T00:00:00Z');
let seq = 0;
const tick = () => new Date((clock += 1000)).toISOString();
const md5 = (s) => createHash('md5').update(s, 'utf8').digest('hex');

const isTrashed = (f) => f.explicitlyTrashed || (f.parents?.[0] && files.has(f.parents[0]) ? isTrashed(files.get(f.parents[0])) : false);
const view = (f) => {
  const { content, ...rest } = f;
  return { ...rest, trashed: isTrashed(f), ...(content !== undefined ? { size: String(Buffer.byteLength(content)) } : {}) };
};

function create(meta, content) {
  const id = meta.id ?? `f${++seq}`;
  if (files.has(id)) return [409, { error: { code: 409, message: 'exists' } }];
  const t = tick();
  const props = {};
  for (const [k, v] of Object.entries(meta.appProperties ?? {})) if (v !== null) props[k] = v;
  const f = {
    id, name: meta.name, mimeType: meta.mimeType, parents: meta.parents ?? ['root'], explicitlyTrashed: false,
    version: '1', modifiedTime: t, createdTime: t, appProperties: props, content,
    md5Checksum: content !== undefined ? md5(content) : undefined
  };
  files.set(id, f);
  return [200, view(f)];
}

function update(id, meta, query, content) {
  const f = files.get(id);
  if (!f) return [404, { error: { code: 404, message: 'not found' } }];
  if (meta.name !== undefined) f.name = meta.name;
  if (meta.trashed !== undefined) f.explicitlyTrashed = meta.trashed;
  if (meta.appProperties) {
    for (const [k, v] of Object.entries(meta.appProperties)) {
      if (v === null) delete f.appProperties[k];
      else f.appProperties[k] = v;
    }
  }
  if (query.get('addParents')) f.parents = [query.get('addParents')];
  if (content !== undefined) {
    f.content = content;
    f.md5Checksum = md5(content);
  }
  f.version = String(Number(f.version) + 1);
  f.modifiedTime = tick();
  return [200, view(f)];
}

function parseMultipart(body, type) {
  const boundary = /boundary=([^;]+)/.exec(type)[1];
  const parts = body.split(`--${boundary}`).slice(1, -1).map((p) => {
    const idx = p.indexOf('\r\n\r\n');
    return p.slice(idx + 4).replace(/\r\n$/, '');
  });
  return { meta: JSON.parse(parts[0]), content: parts[1] };
}

const server = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.end();
  const url = new URL(req.url, 'http://x');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  const send = ([status, data], raw = false) => {
    res.statusCode = status;
    if (raw) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end(data);
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  };
  if (!url.pathname.startsWith('/__') && req.headers.authorization !== 'Bearer test') return send([401, { error: { code: 401, message: 'bad token' } }]);
  const p = url.pathname;
  let m;
  if (p === '/__dump') return send([200, [...files.values()].map(view).map((f, i) => ({ ...f, content: [...files.values()][i].content }))]);
  if ((m = /^\/__web\/(.+)$/.exec(p))) {
    const patch = JSON.parse(body || '{}');
    if (patch.delete) {
      files.delete(m[1]);
      return send([200, {}]);
    }
    if (patch.createFolder) return send(create({ name: patch.createFolder, mimeType: 'application/vnd.google-apps.folder' }));
    return send(update(m[1], { name: patch.name, trashed: patch.trashed }, new URLSearchParams(patch.parent ? { addParents: patch.parent } : {}), patch.content));
  }
  if (p === '/drive/v3/about') return send([200, { user: { permissionId: 'mock-user', emailAddress: 'tester@example.com' } }]);
  if (p === '/drive/v3/files/generateIds') return send([200, { ids: Array.from({ length: Number(url.searchParams.get('count') ?? 1) }, () => 'g' + randomUUID().replace(/-/g, '').slice(0, 20)) }]);
  if (p === '/drive/v3/files' && req.method === 'GET') {
    const q = url.searchParams.get('q') ?? '';
    const kind = /value='(\w+)'/.exec(q)?.[1];
    const live = q.includes('trashed=false');
    return send([200, { files: [...files.values()].filter((f) => f.appProperties?.k === kind && (!live || !isTrashed(f))).map(view) }]);
  }
  if (p === '/drive/v3/files' && req.method === 'POST') return send(create(JSON.parse(body)));
  if (p === '/upload/drive/v3/files' && req.method === 'POST') {
    const { meta, content } = parseMultipart(body, req.headers['content-type']);
    return send(create(meta, content));
  }
  if ((m = /^\/(upload\/)?drive\/v3\/files\/([^/]+)$/.exec(p))) {
    const id = decodeURIComponent(m[2]);
    const f = files.get(id);
    if (req.method === 'GET') {
      if (!f) return send([404, { error: { code: 404, message: 'not found' } }]);
      if (url.searchParams.get('alt') === 'media') return send([200, f.content ?? ''], true);
      return send([200, view(f)]);
    }
    if (req.method === 'DELETE') {
      files.delete(id);
      res.statusCode = 204;
      return res.end();
    }
    if (req.method === 'PATCH') {
      if (m[1]) {
        const { meta, content } = parseMultipart(body, req.headers['content-type']);
        return send(update(id, meta, url.searchParams, content));
      }
      return send(update(id, JSON.parse(body || '{}'), url.searchParams));
    }
  }
  send([404, { error: { code: 404, message: `no route ${req.method} ${p}` } }]);
});
server.listen(port, () => console.log(`mock drive on :${port}`));
