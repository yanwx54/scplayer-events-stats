/**
 * 零依赖浏览器会话（Chrome DevTools Protocol）。
 *
 * eloboard.com 从 2026-12-22 起加了 Cloudflare Turnstile 访问验证：
 * 纯 HTTP（Node fetch）访问 /api/* 和 /events/* 都会 403，只有真实浏览器能自动通过。
 * 服务器出口 IP 还会被判为机房 IP，需要经代理（本机 Clash 反向隧道）出去才能过验证。
 *
 * 这里用 Chrome + Xvfb 打开赛事页过验证，然后在页面上下文里 fetch 官方 JSON API，
 * 供 sync.mjs 复用。不依赖 npm 包（Node 16 可直接运行），也避开 Node 16 没有 WebSocket 的问题。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(p, ms, label) {
  let timer;
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

function findChrome() {
  const cands = [
    process.env.ELOBOARD_CHROME,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  throw new Error('找不到 Chrome，可用 ELOBOARD_CHROME 指定可执行文件路径');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function httpGetJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: reqPath }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error('解析响应失败：' + e.message));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('请求超时')));
  });
}

/* ---------- 最小 WebSocket 客户端（仅用于本机 CDP） ---------- */

class WSClient {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = [];
    this.onmessage = null;
    this.onclose = null;
    this.closed = false;
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => {
      this.closed = true;
      if (this.onclose) this.onclose();
    });
    socket.on('error', () => {
      this.closed = true;
      if (this.onclose) this.onclose();
    });
  }

  static connect(wsUrl) {
    return new Promise((resolve, reject) => {
      const u = new URL(wsUrl);
      const sock = net.connect(Number(u.port), u.hostname);
      const key = crypto.randomBytes(16).toString('base64');
      let handshake = Buffer.alloc(0);
      let done = false;

      const fail = (err) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch { /* ignore */ }
        reject(err);
      };
      sock.setTimeout(15000, () => fail(new Error('连接 DevTools 超时')));
      sock.on('error', fail);

      const onData = (chunk) => {
        handshake = Buffer.concat([handshake, chunk]);
        const idx = handshake.indexOf('\r\n\r\n');
        if (idx < 0) return;
        sock.removeListener('data', onData);
        const head = handshake.slice(0, idx).toString('latin1');
        if (!/^HTTP\/1\.1 101/.test(head)) {
          fail(new Error('WebSocket 握手失败：' + head.split('\r\n')[0]));
          return;
        }
        done = true;
        sock.setTimeout(0);
        const rest = handshake.slice(idx + 4);
        const ws = new WSClient(sock);
        if (rest.length) ws._onData(rest);
        resolve(ws);
      };

      sock.on('connect', () => {
        sock.write(
          `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
            `Host: ${u.host}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n'
        );
      });
      sock.on('data', onData);
    });
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    this._parse();
  }

  _parse() {
    for (;;) {
      const buf = this.buf;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const hi = buf.readUInt32BE(2);
        const lo = buf.readUInt32BE(6);
        len = hi * 4294967296 + lo;
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.slice(off, off + 4);
        off += 4;
      }
      if (buf.length < off + len) return;
      let payload = buf.slice(off, off + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = buf.slice(off + len);

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        this.frag.push(payload);
        if (fin) {
          const full = Buffer.concat(this.frag);
          this.frag = [];
          if (this.onmessage) this.onmessage(full.toString('utf8'));
        }
      }
    }
  }

  _sendFrame(opcode, payload) {
    if (this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeUInt32BE(Math.floor(len / 4294967296), 2);
      header.writeUInt32BE(len >>> 0, 6);
    }
    header[0] = 0x80 | opcode;
    const mask = crypto.randomBytes(4);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  send(text) {
    this._sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.end(); } catch { /* ignore */ }
    try { this.socket.destroy(); } catch { /* ignore */ }
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    ws.onmessage = (str) => {
      let msg;
      try { msg = JSON.parse(str); } catch { return; }
      if (!msg.id || !this.pending.has(msg.id)) return;
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result || {});
    };
    ws.onclose = () => {
      for (const { reject } of this.pending.values()) reject(new Error('DevTools 连接已断开'));
      this.pending.clear();
    };
  }

  call(method, params = {}) {
    const id = ++this.nextId;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return withTimeout(p, 60000, `CDP ${method}`);
  }
}

/* ---------- 对外入口 ---------- */

/**
 * @param {{ proxy?: string, gateUrl?: string, timeoutMs?: number }} opts
 *   proxy: 例如 http://127.0.0.1:17890（服务器经本机反向隧道 → 本机 Clash）
 */
export async function createBrowserSession(opts = {}) {
  const proxy = opts.proxy || process.env.ELOBOARD_PROXY || '';
  const gateUrl =
    opts.gateUrl || 'https://eloboard.com/events/43?tab=results&rk=team';
  const timeoutMs = opts.timeoutMs || 90000;
  const chromePath = findChrome();
  const port = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-chrome-'));

  const args = [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    `--user-data-dir=${profileDir}`,
    '--window-size=1366,900',
    '--lang=ko-KR',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (proxy) args.push(`--proxy-server=${proxy}`);
  args.push('about:blank');

  let cmd = chromePath;
  let cmdArgs = args;
  let detached = false;
  let xvfbRun = null;
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    xvfbRun = ['/usr/bin/xvfb-run', '/usr/local/bin/xvfb-run'].find((p) => {
      try { return fs.existsSync(p); } catch { return false; }
    });
    if (!xvfbRun) {
      throw new Error('无 DISPLAY 环境且找不到 xvfb-run（请安装 xvfb）');
    }
    // 有头 Chrome 在 Xvfb 里更容易通过 Turnstile；detached 便于 close() 时整组清理
    cmd = xvfbRun;
    cmdArgs = ['-a', chromePath, ...args];
    detached = true;
  }

  let stderrTail = '';
  const child = spawn(cmd, cmdArgs, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached,
  });
  child.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-3000);
  });

  let ws = null;
  let cdp = null;
  let closed = false;

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    try { if (ws) ws.close(); } catch { /* ignore */ }
    try {
      if (process.platform !== 'win32' && detached) process.kill(-child.pid, 'SIGTERM');
      else child.kill();
    } catch { /* ignore */ }
    await sleep(300);
    try {
      if (process.platform !== 'win32' && detached) process.kill(-child.pid, 'SIGKILL');
      else if (!child.killed) child.kill('SIGKILL');
    } catch { /* ignore */ }
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  const fail = async (msg) => {
    await cleanup();
    throw new Error(msg + (stderrTail ? `\n  chrome stderr: ${stderrTail.trim().slice(-600)}` : ''));
  };

  try {
    // 等 DevTools 端口就绪
    let ok = false;
    for (let i = 0; i < 80; i++) {
      try {
        await httpGetJson(port, '/json/version');
        ok = true;
        break;
      } catch {
        if (child.exitCode !== null) break;
        await sleep(250);
      }
    }
    if (!ok) await fail('Chrome DevTools 未就绪（可能启动失败）');

    let targets;
    try {
      targets = await httpGetJson(port, '/json/list');
    } catch (e) {
      await fail('读取 DevTools 页面列表失败：' + e.message);
    }
    const target = (targets || []).find((t) => t.type === 'page') || (targets || [])[0];
    if (!target || !target.webSocketDebuggerUrl) await fail('找不到可用的浏览器页面');

    ws = await WSClient.connect(target.webSocketDebuggerUrl);
    cdp = new CDP(ws);
    await cdp.call('Runtime.enable');
  } catch (e) {
    await cleanup();
    throw e;
  }

  const evalValue = async (expression) => {
    const r = await cdp.call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || '页面脚本异常';
      throw new Error(desc);
    }
    return r.result ? r.result.value : undefined;
  };

  const session = {
    proxy,
    async passGate() {
      await cdp.call('Page.navigate', { url: gateUrl });
      const deadline = Date.now() + timeoutMs;
      let last = { title: '', body: '', ready: false };
      while (Date.now() < deadline) {
        await sleep(1500);
        try {
          last = await evalValue(`(() => {
            const html = document.documentElement ? document.documentElement.outerHTML : '';
            return {
              title: document.title || '',
              ready: html.includes('__brow'),
              body: document.body ? document.body.innerText.slice(0, 160) : '',
            };
          })()`);
        } catch {
          continue;
        }
        if (last && last.ready) return last;
        if (last && /확인하지 못했습니다|확인을 마치지 못했습니다/.test(last.body)) {
          await fail('官网 Turnstile 验证失败：' + last.body);
        }
      }
      await fail(`等待官网验证超时（${Math.round(timeoutMs / 1000)}s）：${last.body || last.title || '无响应'}`);
    },

    async getJson(url, tries = 4) {
      for (let i = 1; i <= tries; i++) {
        try {
          const r = await evalValue(`(async () => {
            const res = await fetch(${JSON.stringify(url)}, {
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            });
            const text = await res.text();
            return { ok: res.ok, status: res.status, total: res.headers.get('x-total-count'), text };
          })()`);
          if (!r || !r.ok) throw new Error('HTTP ' + (r ? r.status : '?'));
          return { data: JSON.parse(r.text), total: Number(r.total || 0) };
        } catch (e) {
          if (i === tries) throw e;
          await sleep(700 * i);
        }
      }
    },

    async close() {
      await cleanup();
    },
  };
  return session;
}
