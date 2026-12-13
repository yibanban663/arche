'use strict';
// 第二个合成源站：服务器把页面拼好再发的普通站，没有单页应用那一套约定。“只给回源地址就能起”的用例（e2e/universal-zeroconf.test.js）拿它当源站：
// 边缘一样约定都没配——登录接口、登录结果怎么读、本地存储的键名、空壳页、放行的接口，都没有。
//   /、/about         谁都能开：拼好的页面，带一个样式文件和一个脚本文件
//   /login            登录页：一个表单（用户名、口令），交到 /session
//   /projects         没登录的人：源站把他带到登录页（302）；带着源站自己下的会话饼干才给拼好的列表
//   /away             源站把这一页带到别的站去（302，外站地址）
//   别的地址           404
//   POST /session     账号对了：下发会话饼干，带到 /projects；不对：401
// 名字都是中性的。st.hits 记各个地址被要过几次，st.logins 记登录成功的是谁、失败了几次（不记口令）
const http = require('node:http');
const { once } = require('node:events');

const USERS = { ann: { pw: 'p1', items: ['Alpha', 'Aurora'] }, ben: { pw: 'p2', items: ['Bravo', 'Birch'] } };
const page = (title, body) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + title + '</title><link rel="stylesheet" href="/style.css"><script src="/app.js" defer></script></head><body><nav class="top"><a href="/">Home</a> <a href="/about">About</a> <a href="/projects">Projects</a></nav><main>' + body + '</main></body></html>';

async function startPlain() {
  const st = { hits: {}, logins: [] };
  const sessions = new Map();
  let seq = 0;
  const hit = (k) => { st.hits[k] = (st.hits[k] || 0) + 1; return st.hits[k]; };
  const html = (res, code, text, headers) => { res.writeHead(code, Object.assign({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, headers || {})); res.end(text); };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hit(req.method + ' ' + u.pathname);
      if (req.method === 'POST' && u.pathname === '/session') {
        const f = new URLSearchParams(body), name = String(f.get('username') || '');
        const user = Object.prototype.hasOwnProperty.call(USERS, name) && USERS[name].pw === String(f.get('password') || '') ? USERS[name] : null;
        if (!user) { st.logins.push('fail'); return html(res, 401, page('Sign in', '<h1>Sign in</h1><p class="error">Wrong credentials</p><form method="post" action="/session"><p><label>User <input name="username"></label></p><p><label>Password <input type="password" name="password"></label></p><p><button type="submit">Sign in</button></p></form>')); }
        const sid = 's' + (++seq);
        sessions.set(sid, name);
        st.logins.push(name);
        res.writeHead(303, { 'set-cookie': 'plain_sid=' + sid + '; Path=/; HttpOnly', location: '/projects', 'cache-control': 'no-store' });
        return res.end();
      }
      if (u.pathname === '/style.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' }); return res.end('.top a{margin-right:12px}.lead{color:#234}'); }
      if (u.pathname === '/app.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); return res.end("document.body.setAttribute('data-app', 'ran');"); }
      if (u.pathname === '/') return html(res, 200, page('Home', '<h1>Home</h1><p class="lead">A page put together by the server.</p>'));
      if (u.pathname === '/about') return html(res, 200, page('About', '<h1>About</h1><p>Another page anyone can open.</p>'));
      if (u.pathname === '/login') return html(res, 200, page('Sign in', '<h1>Sign in</h1><form method="post" action="/session"><p><label>User <input name="username"></label></p><p><label>Password <input type="password" name="password"></label></p><p><button type="submit">Sign in</button></p></form>'));
      if (u.pathname === '/projects') {
        const m = /(?:^|;\s*)plain_sid=([a-z0-9]+)(?:;|$)/.exec(String(req.headers.cookie || ''));
        const name = m ? sessions.get(m[1]) : null;
        if (!name) { res.writeHead(302, { location: '/login?next=/projects', 'cache-control': 'no-store' }); return res.end(); }
        return html(res, 200, page('Projects', '<h1>Projects</h1><ul class="items">' + USERS[name].items.map((x) => '<li>' + x + '</li>').join('') + '</ul>'));
      }
      if (u.pathname === '/away') { res.writeHead(302, { location: 'https://elsewhere.example/x', 'cache-control': 'no-store' }); return res.end(); }
      html(res, 404, page('Not found', '<h1>Not found</h1>'));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port, st, close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); } };
}
module.exports = { startPlain, USERS };
