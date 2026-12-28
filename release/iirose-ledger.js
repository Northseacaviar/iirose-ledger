/*! iirose 账本 v0.1.0 */
(function () {
  'use strict';

  const VERSION = '0.1.6';
  const VERSION_CODE = 7;
  try { window.__IIROSE_LEDGER_VERSION__ = VERSION; } catch (e) { }
  if (window.__IIROSE_LEDGER__) return;   // 幂等：重复注入只跑一次

  const STORE_KEY = 'iirose_ledger_v1';
  const TAG = '[账本]';

  /* ==========================================================================
   * STORAGE：官方插件形态（Ext.Service）与存储适配
   * ========================================================================== */
  // #region STORAGE
  const PKG_NAME = 'Northseacaviar.iiroseLedger';
  const PKG_META = {
    name: 'IIROSE 账本',
    author: 'Northseacaviar',
    privacy: '只在浏览器本地读取自己的余额、银行存款、资料卡与信箱通知帧，用于本地记账与资产曲线；不向任何第三方发送数据。',
    versionName: VERSION,
    versionCode: VERSION_CODE,
    description: '记录总资产变化与收支流水（金钱 + 存款 + 店铺保障金净额 − 欠款）。',
    outerLoad: '',
    icon: '', cover: '', poster: '',
    device: '*',
    runAt: 'allReady',
  };

  let service = null;
  try {
    if (typeof Ext !== 'undefined' && Ext && Ext.Service && typeof Ext.Service.install === 'function') {
      service = Ext.Service.install(PKG_NAME, PKG_META);
    }
  } catch (e) { service = null; }

  const storageMode = service ? 'service' : 'local';
  function storageRead(key) {
    try {
      if (service) { const v = service.settings(key); return v === undefined ? null : v; }
      return localStorage.getItem(key);
    } catch (e) { return null; }
  }
  function storageWrite(key, text) {
    try {
      if (service) service.settings(key, text); else localStorage.setItem(key, text);
      return null;
    } catch (e) { return e || new Error('unknown'); }
  }
  // #endregion STORAGE

  /* ==========================================================================
   * CORE：纯函数（不碰 DOM / window，可被 tests/core.test.js 单独 extract 跑）
   * ========================================================================== */
  // #region CORE
  const SHOP_MIN = 500;

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(String(v).trim());
    return isFinite(n) ? n : null;
  }
  function round4(n) { return Math.round((Number(n) || 0) * 10000) / 10000; }
  function fmt(n, d) {
    const x = Number(n);
    if (!isFinite(x)) return '-';
    const p = d === undefined ? 2 : d;
    return x.toFixed(p).replace(/\.?0+$/, (m) => (m.indexOf('.') === 0 ? '' : m));
  }

  /* 余额回包：`$19.691 */
  function parseBalanceReply(msg) {
    if (typeof msg !== 'string' || msg.indexOf('`$') !== 0) return null;
    const v = num(msg.slice(2));
    return v === null ? null : { coin: v };
  }

  /* 自身信息回包：$?1"username"email"..."uid"..."room"phone — 兼容旧格式（无 1 前缀） */
  function parseSelfInfo(msg) {
    if (typeof msg !== 'string' || msg.indexOf('$?') !== 0) return null;
    let p = msg.slice(2).split('"');
    if (p[0] === '1') p = p.slice(1);
    if (p[0] === '') p = p.slice(1);
    if (p.length < 16) return null;
    return { username: p[0] || '', uid: p[14] || '' };
  }

  /* 银行回包：>$4823882.474"2987.095"0 0"12 0"19.691"0 0.0123"160
   * 适配器口径：deposit = 第 4 段空格前数字；第 5 段是余额（钞）。字段语义待真机再核，raw 原样留存。 */
  function parseBankReply(msg) {
    if (typeof msg !== 'string' || msg.indexOf('>$') !== 0) return null;
    const p = msg.slice(2).split('"');
    const dep = num((p[3] || '').split(' ')[0]);
    return {
      total: num(p[0]), income: num(p[1]),
      slot2: (p[2] || '').split(' ').map(num),
      deposit: dep === null ? null : dep,
      balance: num(p[4]),
      slot5: (p[5] || '').split(' ').map(num),
      credit: num(p[6]),
      raw: p,
    };
  }

  function decodeName(s) {
    const t = String(s || '');
    try { return decodeURIComponent(t); } catch (e) { return t; }
  }

  /* 资料卡回包：+1>姓>名>...（站点按 > 分格；[17]=金钱 [32]=信用 [33]=存款 [34]=欠款）
   * 适配器 FullUserProfileByName 口径：data.slice(1).split('>')，显示名 = p[1]+p[2]。 */
  function parseProfileReply(msg) {
    if (typeof msg !== 'string' || msg.charAt(0) !== '+' || msg.charAt(1) === '$') return null;
    const p = msg.slice(1).split('>');
    if (p[0] !== '1' || p.length < 35) return null;
    const name = (decodeName(p[1] || '') + decodeName(p[2] || '')).trim();
    const money = num(p[17]), deposit = num(p[33]), debt = num(p[34]), credit = num(p[32]);
    if (money === null && deposit === null && debt === null && !name) return null;
    return { name: name, money: money, deposit: deposit, debt: debt, credit: credit, donation: num(p[35]), raw: p };
  }

  /* 从房间公屏 / 私聊 / 弹幕帧里收集 uid → 昵称（这些帧都带 uid） */
  function parseUserRefs(msg) {
    const out = [];
    if (typeof msg !== 'string' || !msg.length) return out;
    try {
      if (msg.charAt(0) === '"') {
        let rest = msg.replace(/^"+/, '');
        const f = rest.split('>');
        if (f.length >= 9 && /^\d{9,11}$/.test(f[0])) {
          // 私聊：ts>uid>name>avatar>...
          if (/^[0-9a-f]{13}$/i.test(f[1])) out.push({ uid: f[1], name: decodeName(f[2] || '').trim() });
          // 公屏：ts>avatar>name>content>...>uid(第 9 格)
          else if (f[8] && /^[0-9a-f]{13}$/i.test(f[8])) out.push({ uid: f[8], name: decodeName(f[2] || '').trim() });
        }
      } else if (msg.charAt(0) === '=') {
        const f = msg.slice(1).split('>');
        if (f.length >= 8 && f[7] && /^[0-9a-f]{13}$/i.test(f[7])) out.push({ uid: f[7], name: decodeName(f[0] || '').trim() });
      }
    } catch (e) { }
    return out;
  }

  /* 信箱帧 @*：记录以 < 分、字段以 > 分；'$' 是转账/打赏（带金额）。
   * 形状按特征找，不认死下标（真机 6 格与文档 7 格都存在）。 */
  function parseMailFrame(msg) {
    const out = [];
    if (typeof msg !== 'string' || msg.indexOf('@*') !== 0) return out;
    const payload = msg.slice(2);
    const recs = payload.split('<');
    for (let i = 0; i < recs.length; i++) {
      let rec = recs[i];
      rec = rec.replace(/^"+|"+$/g, '');
      if (!rec) continue;
      const f = rec.split('>');
      if (f.length < 4 || f.length > 10) continue;
      let marker = '', mkIdx = -1;
      for (let k = 1; k < f.length; k++) {
        const ci = f[k] ? f[k].indexOf("'") : -1;
        if (ci >= 0) { marker = f[k].slice(ci); mkIdx = k; break; }
      }
      if (!marker || marker.charAt(1) !== '$') continue;
      let ts = 0, color = '';
      for (let k = 0; k < f.length; k++) {
        if (!ts && /^\d{9,11}$/.test(f[k])) ts = Number(f[k]);
        if (!color && /^[0-9a-fA-F]{6}$/.test(f[k])) color = f[k];
      }
      const m = /^\$([0-9]+(?:\.[0-9]+)?)\s*(.*)$/.exec(marker.slice(1));
      if (!m) continue;
      const amount = num(m[1]);
      if (amount === null || !(amount > 0)) continue;
      out.push({
        name: (f[0] || '').trim(),
        amount: amount,
        note: (m[2] || '').trim(),
        ts: ts ? ts * 1000 : 0,
        color: color,
        fields: f,
      });
    }
    return out;
  }

  /* 支出：客户端发出的转账 +${"g":"uid","c":10,"m":"备注"} */
  function parseTransferOut(msg) {
    if (typeof msg !== 'string' || msg.indexOf('+$') !== 0) return null;
    let o;
    try { o = JSON.parse(msg.slice(2)); } catch (e) { return null; }
    if (!o || o.g === undefined) return null;
    const amount = num(o.c);
    if (amount === null || !(amount > 0)) return null;
    return { uid: String(o.g), amount: amount, note: String(o.m || '') };
  }

  /* 总资产 = 钞 + 存款 + max(0, 店铺保障金 − 500) − 欠款；信用不参与 */
  function calcTotal(st) {
    const coin = num(st && st.coin) || 0;
    const dep = num(st && st.deposit) || 0;
    const shop = num(st && st.shop) || 0;
    const debt = num(st && st.debt) || 0;
    const shopNet = Math.max(0, shop - SHOP_MIN);
    return {
      total: round4(coin + dep + shopNet - debt),
      coin: round4(coin), deposit: round4(dep),
      shop: round4(shop), shopNet: round4(shopNet),
      debt: round4(debt),
    };
  }

  /* 账户状态的结构化复制（纯函数，便于测试） */
  function mergeState(st, patch) {
    const out = Object.assign({ coin: null, deposit: null, debt: null, shop: null, credit: null, shopAuto: null }, st || {});
    if (patch) {
      const keys = ['coin', 'deposit', 'debt', 'shop', 'credit', 'shopAuto'];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (patch[k] !== undefined && patch[k] !== null) out[k] = num(patch[k]);
      }
    }
    return out;
  }

  function normConf(c) {
    c = c && typeof c === 'object' ? c : {};
    return {
      shopManual: num(c.shopManual) === null ? null : num(c.shopManual),
      fab: c.fab && typeof c.fab.left === 'number' ? { left: c.fab.left, top: c.fab.top } : null,
      panel: c.panel && typeof c.panel.left === 'number' ? { left: c.panel.left, top: c.panel.top } : null,
    };
  }
  function normLedger(o) {
    o = o && typeof o === 'object' ? o : {};
    const entries = Array.isArray(o.entries) ? o.entries.filter((e) => e && isFinite(e.t) && isFinite(e.amount)).slice(-3000) : [];
    const points = Array.isArray(o.points) ? o.points.filter((p) => p && isFinite(p.t) && isFinite(p.total)).slice(-4000) : [];
    return {
      v: 1,
      startAt: isFinite(o.startAt) ? o.startAt : Date.now(),
      entries: entries,
      points: points,
      state: mergeState(o.state),
      conf: normConf(o.conf),
      lastUid: o.lastUid || '',
      lastUname: o.lastUname || '',
      seenMail: Array.isArray(o.seenMail) ? o.seenMail.slice(-300) : [],
    };
  }
  // #endregion CORE

  /* ==========================================================================
   * 运行时状态
   * ========================================================================== */
  let store = normLedger(null);
  let ui = {};
  let api = null;
  let hookedSocket = null;
  let hookedSend = null;
  let sentUidReq = false;
  let uid = '';
  let username = '';
  let lastCoinSeen = null;
  let pendingCoinEvents = [];      // 已记账但尚未在余额里体现的变动 [{t, delta}]
  let diagFrames = [];             // 最近 g/f/+ 帧原文（诊断用）
  let lastBankRaw = null;          // 最近一次银行回包（诊断用）
  let hookInstalls = 0;            // socket 钩子装了次数（诊断：怀疑重复钩子导致重复记账）
  let lastMailFrame = '';          // 上一帧 @* 原文（钩子叠加兜底去重）
  let lastMailFrameAt = 0;
  const uidNames = {};             // uid → 昵称（从房间/私聊/弹幕帧与资料卡回包学习）
  const profileQueue = [];         // 待查用户名的 uid 队列（站点同一时刻只允许一个资料查询）
  let profileInFlight = null;
  let profileTimer = null;
  let lastError = '';
  let saveFailed = false;
  let pollTimer = null;
  let lastReqAt = 0;
  const FAB_SIZE = 46;
  const POLL_MS = 20000;

  function log() {
    try { console.log.apply(console, [TAG].concat([].slice.call(arguments))); } catch (e) { }
  }
  function noteError(where, e) {
    lastError = where + ': ' + ((e && e.message) || e);
    try { console.warn(TAG, lastError); } catch (_) { }
  }

  function loadStore() {
    try {
      const raw = storageRead(STORE_KEY);
      if (!raw) { store = normLedger(null); return; }
      const o = JSON.parse(raw);
      store = normLedger(o);
      if (!store.startAt) store.startAt = Date.now();
    } catch (e) { noteError('读账本', e); store = normLedger(null); }
  }
  function saveStore() {
    const err = storageWrite(STORE_KEY, JSON.stringify(store));
    saveFailed = !!err;
    if (err) noteError('写账本', err);
  }

  function now() { return Date.now(); }
  function dayStr(t) {
    const d = new Date(t);
    const p = (n) => (n < 10 ? '0' + n : '' + n);
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function timeStr(t) {
    const d = new Date(t);
    const p = (n) => (n < 10 ? '0' + n : '' + n);
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function effectiveShop(st) {
    if (st.shopAuto !== null && st.shopAuto !== undefined) return st.shopAuto;
    return store.conf.shopManual;
  }
  function currentTotal() {
    const st = Object.assign({}, store.state, { shop: effectiveShop(store.state) });
    return calcTotal(st);
  }

  function recordPoint(force) {
    const c = currentTotal();
    if (c.coin === null && c.deposit === null && c.shop === null && c.debt === null) return;
    const pts = store.points;
    const last = pts[pts.length - 1];
    if (last && !force && Math.abs(last.total - c.total) < 0.0005) return;
    if (last && !force) {
      // 同摘要只更时间
      if (last.coin === c.coin && last.deposit === c.deposit && last.shopNet === c.shopNet && last.debt === c.debt) return;
    }
    pts.push({ t: now(), total: c.total, coin: c.coin, deposit: c.deposit, shopNet: c.shopNet, debt: c.debt });
    if (pts.length > 4000) pts.splice(0, pts.length - 4000);
    saveStore();
  }

  function addEntry(e) {
    const entry = {
      id: 'e' + now() + Math.floor(Math.random() * 1000),
      t: e.t || now(), kind: e.kind || 'adj', amount: round4(e.amount || 0),
      name: e.name || '', note: e.note || '', via: e.via || '', uid: e.uid || '',
    };
    if (!entry.amount) return null;
    store.entries.push(entry);
    if (store.entries.length > 3000) store.entries.splice(0, store.entries.length - 3000);
    saveStore();
    return entry;
  }

  function commitState(patch) {
    const before = currentTotal().total;
    const st = mergeState(store.state, patch);
    if (patch && patch.shop !== undefined && patch.shop !== null) {
      st.shopAuto = null;
      // shop 来自自动识别时存 shopAuto；手动值存 conf
    }
    store.state = st;
    const after = currentTotal().total;
    if (before !== after) recordPoint(true);
    else recordPoint(false);
    saveStore();
    paint();
  }

  /* ---- 帧处理 ---- */
  function learnUser(u, name) {
    if (!u || !name) return;
    if (uidNames[u] === name) return;
    uidNames[u] = name;
    let changed = false;
    for (let i = 0; i < store.entries.length; i++) {
      const e = store.entries[i];
      if (e && e.uid === u && e.name !== name) { e.name = name; changed = true; }
    }
    if (u === store.lastUid && store.lastUname !== name) { store.lastUname = name; username = name; changed = true; }
    if (changed) { saveStore(); paint(); }
  }
  function queueResolveUid(u) {
    if (!u || uidNames[u]) return;
    if (profileQueue.indexOf(u) >= 0 || profileInFlight === u) return;
    profileQueue.push(u);
    kickProfile();
  }
  function kickProfile() {
    if (profileInFlight || !profileQueue.length) return;
    if (!sendRaw('+&' + profileQueue[0])) return;   // socket 未就绪，等下次 tick 再来
    profileInFlight = profileQueue.shift();
    if (profileTimer) clearTimeout(profileTimer);
    profileTimer = setTimeout(() => { profileInFlight = null; profileTimer = null; kickProfile(); }, 1800);
  }

  function handleFrame(msg) {
    if (typeof msg !== 'string' || !msg.length) return;
    const c0 = msg.charAt(0);
    try {
      const refs = parseUserRefs(msg);
      for (let i = 0; i < refs.length; i++) learnUser(refs[i].uid, refs[i].name);
      if (c0 === '`' && msg.charAt(1) === '$') {
        const r = parseBalanceReply(msg);
        if (r) onCoin(r.coin);
        return;
      }
      if (c0 === '>' && msg.charAt(1) === '$') {
        const r = parseBankReply(msg);
        if (r) { lastBankRaw = r; }   // 字段语义待真机核对，暂不覆盖存款（以资料卡 [33] 为准）
        return;
      }
      if (c0 === '+' && msg.charAt(1) !== '$') {
        const r = parseProfileReply(msg);
        if (r) {
          if (profileInFlight) {
            learnUser(profileInFlight, r.name);
            profileInFlight = null;
            if (profileTimer) { clearTimeout(profileTimer); profileTimer = null; }
            kickProfile();
          } else if (r.name && uid) learnUser(uid, r.name);
          const patch = {};
          if (r.money !== null) patch.coin = r.money;
          if (r.deposit !== null) patch.deposit = r.deposit;
          if (r.debt !== null) patch.debt = r.debt;
          if (r.credit !== null) patch.credit = r.credit;
          commitState(patch);
        }
        return;
      }
      if (c0 === '$' && msg.charAt(1) === '?') {
        const r = parseSelfInfo(msg);
        if (r && r.uid) {
          uid = r.uid; username = r.username;
          store.lastUid = uid; store.lastUname = username; saveStore();
          requestProfile();
          paint();
        }
        return;
      }
      if (c0 === '@') {
        const nowTs = now();
        if (lastMailFrame === msg && nowTs - lastMailFrameAt < 2000) return;  // 同帧被重复送入（钩子叠加兜底）
        lastMailFrame = msg; lastMailFrameAt = nowTs;
        diagFrames.push({ t: nowTs, msg: msg.length > 1200 ? msg.slice(0, 1200) + '…[截断]' : msg });
        if (diagFrames.length > 40) diagFrames.shift();
        const inc = parseMailFrame(msg);
        for (let i = 0; i < inc.length; i++) {
          const x = inc[i];
          const nm = x.name || '未知';
          const key = nm + '|' + x.amount + '|' + x.note + '|' + (x.ts || '');
          if (store.seenMail.indexOf(key) >= 0) continue;   // 同一条信箱记录被重复下发/重复解析
          store.seenMail.push(key);
          if (store.seenMail.length > 300) store.seenMail.shift();
          addEntry({ t: x.ts || now(), kind: 'in', amount: x.amount, name: nm, note: x.note, via: 'mail' });
          pendingCoinEvents.push({ t: x.ts || now(), delta: x.amount });
          log('收入 ' + x.amount + ' 来自 ' + nm + (x.note ? '（' + x.note + '）' : ''));
        }
        if (inc.length) { saveStore(); paint(); requestAll(1200); }
        return;
      }
      if (c0 === 'g' || c0 === 'f') {
        diagFrames.push({ t: now(), msg: msg.length > 4000 ? msg.slice(0, 4000) + '…[截断]' : msg });
        if (diagFrames.length > 40) diagFrames.shift();
      }
    } catch (e) { noteError('处理帧 ' + c0, e); }
  }

  function onCoin(coin) {
    if (lastCoinSeen === null) {
      lastCoinSeen = coin;
      store.state = mergeState(store.state, { coin: coin });
      recordPoint(false); saveStore(); paint();
      return;
    }
    const delta = round4(coin - lastCoinSeen);
    if (Math.abs(delta) < 0.0005) return;
    // 用已记账的待确认事件解释这次变动
    let explained = 0;
    const keep = [];
    for (let i = 0; i < pendingCoinEvents.length; i++) {
      const ev = pendingCoinEvents[i];
      if (ev.t <= now() + 5000) explained += ev.delta; else keep.push(ev);
    }
    pendingCoinEvents = keep;
    const un = round4(delta - explained);
    lastCoinSeen = coin;
    store.state = mergeState(store.state, { coin: coin });
    if (Math.abs(un) >= 0.005) {
      addEntry({ t: now(), kind: un > 0 ? 'in' : 'out', amount: Math.abs(un), name: '未归因', note: '余额变动未匹配到信箱/转账', via: 'auto' });
    }
    recordPoint(false); saveStore(); paint();
  }

  /* 转账支出（本机发出） */
  function handleSend(msg) {
    if (typeof msg !== 'string') return;
    try {
      const t = parseTransferOut(msg);
      if (!t) return;
      const known = uidNames[t.uid] || '';
      addEntry({ t: now(), kind: 'out', amount: t.amount, name: known || '（解析中）', uid: t.uid, note: t.note, via: 'transfer' });
      pendingCoinEvents.push({ t: now(), delta: -t.amount });
      queueResolveUid(t.uid);
      log('支出 ' + t.amount + ' → ' + (known || t.uid) + (t.note ? '（' + t.note + '）' : ''));
      saveStore(); paint();
      requestAll(1200);
    } catch (e) { noteError('处理发送', e); }
  }

  /* ---- socket 钩子 ---- */
  function tryHook() {
    const s = window.socket;
    if (!s) return false;
    let ok = true;
    try {
      // 只在 socket 对象本身上记一次性标记：站点若把 _onmessage 做成每次读都返回新函数的访问器，
      // 在函数上打 __ledWrap 会每天 tick 套一层（实测重复记账数随时间增长：5 次 → 24 次）。
      if (typeof s._onmessage === 'function' && !s.__ledOnMsgHooked) {
        const orig = s._onmessage;
        const w = function () {
          try { if (arguments[0]) handleFrame(arguments[0]); } catch (e) { noteError('收包', e); }
          return orig.apply(this, arguments);
        };
        w.__ledWrap = true;
        s._onmessage = w;
        s.__ledOnMsgHooked = true;
        hookedSocket = s;
        hookInstalls++;
      }
      if (typeof s.send === 'function' && !s.__ledSendHooked) {
        const origSend = s.send;
        const w = function (m) {
          try { handleSend(m); } catch (e) { noteError('发包', e); }
          return origSend.apply(this, arguments);
        };
        w.__ledWrap = true;
        s.send = w;
        s.__ledSendHooked = true;
        hookedSend = true;
      }
    } catch (e) { ok = false; noteError('挂 socket', e); }
    if (ok && !sentUidReq) { sentUidReq = true; requestSelf(); }
    return ok;
  }

  function sendRaw(m) {
    try {
      const s = window.socket;
      if (s && typeof s.send === 'function' && s.readyState === 1) { s.send(m); return true; }
    } catch (e) { noteError('发送 ' + m, e); }
    return false;
  }
  function requestSelf() { return sendRaw('$1'); }
  function requestBalance() { return sendRaw('=$'); }
  function requestBank() { return sendRaw('>*'); }
  function requestProfile() {
    if (!uid) return false;
    if (profileInFlight || profileQueue.length) return false;   // 同一时刻只发一个资料查询，回包无来源可辨
    if (!sendRaw('+&' + uid)) return false;
    profileInFlight = uid;
    if (profileTimer) clearTimeout(profileTimer);
    profileTimer = setTimeout(() => { profileInFlight = null; profileTimer = null; kickProfile(); }, 1800);
    return true;
  }
  function requestAll(delay) {
    const run = () => { requestBalance(); requestBank(); if (uid) requestProfile(); else requestSelf(); };
    if (delay) setTimeout(run, delay); else run();
  }

  function looksLikeUid(s) { return /^[0-9a-f]{12,14}$/i.test(String(s || '')); }
  /* 老版本把转出对象记成了 uid（via=transfer 且 name 就是 uid，无 uid 字段）——载入时迁成待解析 */
  function migrateOldEntries() {
    let changed = false;
    for (let i = 0; i < store.entries.length; i++) {
      const e = store.entries[i];
      if (!e || e.via !== 'transfer') continue;
      if (!e.uid && looksLikeUid(e.name)) { e.uid = e.name; e.name = '（解析中）'; changed = true; }
      if (e.uid && (!e.name || e.name === e.uid || e.name === '（解析中）')) queueResolveUid(e.uid);
    }
    if (changed) saveStore();
  }
  function tick() {
    tryHook();
    kickProfile();
    requestAll(0);
  }

  /* ==========================================================================
   * UI
   * ========================================================================== */
  function el(tag, style, text) {
    const n = document.createElement(tag);
    if (style) for (const k in style) n.style[k] = style[k];
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function imp(tag, style, text) {
    const n = document.createElement(tag);
    if (style) for (const k in style) n.style.setProperty(k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()), style[k], 'important');
    if (text !== undefined) n.textContent = text;
    return n;
  }
  const POINTER_MOUSE_GAP = 80;
  function onPress(node, fn) {
    let pressed = false, firedByGesture = false, lastPointerAt = 0;
    const down = () => { pressed = true; firedByGesture = false; };
    const up = () => { if (pressed) { fn(); firedByGesture = true; } pressed = false; };
    const compat = () => (Date.now() - lastPointerAt) < POINTER_MOUSE_GAP;
    node.addEventListener('pointerdown', () => { lastPointerAt = Date.now(); down(); });
    node.addEventListener('pointerup', () => { lastPointerAt = Date.now(); up(); });
    node.addEventListener('mousedown', () => { if (compat()) return; down(); });
    node.addEventListener('mouseup', () => { if (compat()) return; up(); });
    node.addEventListener('click', () => { if (compat()) return; if (firedByGesture) { firedByGesture = false; return; } fn(); });
    document.addEventListener('mouseup', () => { pressed = false; });
    return node;
  }
  function clampToViewport(left, top, w, h) {
    const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    const maxL = Math.max(4, vw - (w || FAB_SIZE) - 4), maxT = Math.max(4, vh - (h || FAB_SIZE) - 4);
    return { left: Math.round(Math.min(Math.max(4, left), maxL)), top: Math.round(Math.min(Math.max(4, top), maxT)) };
  }
  function defaultFabPos() {
    const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    let left = vw - 60, top = vh - 320;
    if (vw < 520) { left = vw - FAB_SIZE - 8; top = Math.round(vh / 2 - FAB_SIZE / 2); }
    if (top < 8) top = vh - FAB_SIZE - 60;
    return clampToViewport(left, top, FAB_SIZE, FAB_SIZE);
  }
  function makeDraggable(node, handle, onClick, onDrop) {
    let sx = 0, sy = 0, ox = 0, oy = 0, moved = 0, dragging = false;
    let gid = 0, ended = -1, usingPointer = false;
    let ew = 0, eh = 0, vdx = 0, vdy = 0;
    const DRAG_MIN = 5;
    try { handle.style.touchAction = 'none'; } catch (_) { }
    const start = (e) => {
      if (e.pointerType === 'mouse' && e.button) return;
      if (e.target && e.target.closest && e.target.closest('[data-led-nodrag]')) return;
      gid++; dragging = true; moved = 0;
      sx = e.clientX; sy = e.clientY;
      ox = node.offsetLeft; oy = node.offsetTop;
      const r0 = node.getBoundingClientRect();
      ew = r0.width || node.offsetWidth || 0; eh = r0.height || node.offsetHeight || 0;
      vdx = r0.left - ox; vdy = r0.top - oy;
      try { if (e.pointerId !== undefined && handle.setPointerCapture) handle.setPointerCapture(e.pointerId); } catch (_) { }
      if (e.cancelable) e.preventDefault();
    };
    const move = (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      moved = Math.max(moved, Math.abs(dx) + Math.abs(dy));
      if (moved >= DRAG_MIN) {
        const r = node.getBoundingClientRect();
        const p = clampToViewport(ox + dx + vdx, oy + dy + vdy, r.width || ew, r.height || eh);
        node.style.left = Math.round(p.left - vdx) + 'px';
        node.style.top = Math.round(p.top - vdy) + 'px';
      }
    };
    const end = () => {
      if (!dragging || ended === gid) return;
      ended = gid; dragging = false;
      if (moved < DRAG_MIN) { if (onClick) onClick(); return; }
      const r = node.getBoundingClientRect();
      const p = clampToViewport(r.left, r.top, r.width || ew, r.height || eh);
      const nl = Math.round(p.left - vdx), nt = Math.round(p.top - vdy);
      if (nl !== node.offsetLeft || nt !== node.offsetTop) { node.style.left = nl + 'px'; node.style.top = nt + 'px'; }
      if (onDrop) onDrop(node.offsetLeft, node.offsetTop);
    };
    handle.addEventListener('pointerdown', (e) => { usingPointer = true; start(e); });
    handle.addEventListener('pointerup', () => { usingPointer = false; end(); });
    handle.addEventListener('pointercancel', () => { dragging = false; ended = gid; });
    handle.addEventListener('pointermove', move);
    handle.addEventListener('mousedown', (e) => { if (usingPointer) return; start(e); });
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', () => { end(); });
  }

  function paint() {
    if (!ui.totalEl) return;
    const c = currentTotal();
    ui.totalEl.textContent = (c.total >= 0 ? '' : '-') + fmt(Math.abs(c.total), 2) + ' 钞';
    ui.breakEl.textContent = '钞 ' + (c.coin === null ? '—' : fmt(c.coin, 2)) +
      ' · 存款 ' + (c.deposit === null ? '—' : fmt(c.deposit, 2)) +
      ' · 店铺 ' + (c.shop ? fmt(c.shopNet, 2) : '—') +
      ' · 欠款 ' + (c.debt === null ? '—' : fmt(c.debt, 2)) +
      ' · 信用 ' + (store.state.credit === null ? '—' : fmt(store.state.credit, 1));
    if (ui.statusEl) {
      const hooked = !!(hookedSocket && window.socket === hookedSocket);
      ui.statusEl.textContent = 'v' + VERSION + ' · ' + (hooked ? '已连接' : '等待 socket') +
        (saveFailed ? ' · 存盘失败' : '') + (lastError ? ' · 最近错: ' + lastError : '');
      ui.statusEl.style.color = hooked ? '#9fb0c4' : '#d0a04a';
    }
    if (ui.shopInp) {
      const want = store.conf.shopManual === null ? '' : String(store.conf.shopManual);
      if (document.activeElement !== ui.shopInp && ui.shopInp.value !== want) ui.shopInp.value = want;
    }
    if (ui.listEl) {
      ui.listEl.innerHTML = '';
      const es = store.entries.slice(-60).reverse();
      if (!es.length) ui.listEl.appendChild(el('div', { color: '#7f8896', padding: '8px 2px' }, '还没有流水。收到转账/打赏或自己转出后自动记下。'));
      const inCol = el('div', { flex: '1', minWidth: '0' });
      const outCol = el('div', { flex: '1', minWidth: '0' });
      const headRow = el('div', { display: 'flex', gap: '10px', margin: '2px 0 4px', fontSize: '11px', color: '#7f98a8' });
      headRow.appendChild(el('div', { flex: '1' }, '收入'));
      headRow.appendChild(el('div', { flex: '1' }, '支出'));
      const makeItem = (e) => {
        const box = el('div', { padding: '4px 0', borderBottom: '1px solid #232a34' });
        const l1 = el('div', { display: 'flex', justifyContent: 'space-between', gap: '4px', alignItems: 'baseline' });
        l1.appendChild(el('span', { color: '#7f8896', fontSize: '10.5px', whiteSpace: 'nowrap' }, timeStr(e.t)));
        l1.appendChild(el('span', { color: e.kind === 'in' ? '#6fd18a' : '#e07a7a', fontWeight: '600', fontSize: '12px', whiteSpace: 'nowrap' },
          (e.kind === 'in' ? '+' : '−') + fmt(e.amount, 2)));
        box.appendChild(l1);
        const who = e.name || '未知';
        const txt = who + (e.note ? ' · ' + e.note : '') + (e.via === 'auto' ? ' 〔自动〕' : '');
        box.appendChild(el('div', { color: '#c9d1dc', fontSize: '11px', marginTop: '2px', wordBreak: 'break-all', lineHeight: '1.35' }, txt));
        return box;
      };
      for (let i = 0; i < es.length; i++) {
        const e = es[i];
        (e.kind === 'in' ? inCol : outCol).appendChild(makeItem(e));
      }
      if (!inCol.children.length) inCol.appendChild(el('div', { color: '#4e5866', fontSize: '11px', padding: '4px 0' }, '—'));
      if (!outCol.children.length) outCol.appendChild(el('div', { color: '#4e5866', fontSize: '11px', padding: '4px 0' }, '—'));
      ui.listEl.appendChild(headRow);
      const cols = el('div', { display: 'flex', gap: '10px', alignItems: 'flex-start' });
      cols.appendChild(inCol); cols.appendChild(outCol);
      ui.listEl.appendChild(cols);
    }
    if (ui.sumEl) {
      let inc = 0, out = 0;
      for (let i = 0; i < store.entries.length; i++) {
        const e = store.entries[i];
        if (e.kind === 'in') inc += e.amount; else out += e.amount;
      }
      ui.sumEl.textContent = '记录 ' + store.entries.length + ' 笔 · 收 ' + fmt(inc, 2) + ' · 支 ' + fmt(out, 2) + ' · 资产点 ' + store.points.length;
    }
  }

  function buildUi() {
    const fabPos = store.conf.fab ? clampToViewport(store.conf.fab.left, store.conf.fab.top, FAB_SIZE, FAB_SIZE) : defaultFabPos();
    const fab = el('div', {
      position: 'fixed', left: fabPos.left + 'px', top: fabPos.top + 'px', width: FAB_SIZE + 'px', height: FAB_SIZE + 'px',
      borderRadius: '50%', background: '#1f2a3a', border: '1px solid #3a4b63', color: '#dbe6f3',
      display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '16px', fontWeight: '700',
      cursor: 'pointer', zIndex: '2147483000', userSelect: 'none', boxShadow: '0 2px 10px rgba(0,0,0,.45)',
      fontFamily: '"Microsoft YaHei",system-ui,sans-serif',
    }, '账');
    fab.setAttribute('data-iirose-led-fab', '1');
    fab.title = 'IIROSE 账本 v' + VERSION;

    const panel = el('div', {
      position: 'fixed', display: 'none', width: '340px', maxWidth: 'calc(100vw - 16px)', maxHeight: '72vh',
      flexDirection: 'column', background: '#151a22', color: '#d8e0ea', border: '1px solid #334458',
      borderRadius: '10px', boxShadow: '0 8px 28px rgba(0,0,0,.55)', zIndex: '2147483100',
      fontFamily: '"Microsoft YaHei",system-ui,sans-serif', fontSize: '13px', overflow: 'hidden',
    });
    panel.setAttribute('data-iirose-led-panel', '1');
    const head = el('div', {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px',
      background: '#1b2330', borderBottom: '1px solid #2a3646', cursor: 'move', userSelect: 'none',
    });
    head.appendChild(el('span', { fontWeight: '600', fontSize: '14px' }, 'IIROSE 账本 v' + VERSION));
    const closeX = el('span', { cursor: 'pointer', color: '#93a3b6', padding: '0 4px', fontSize: '15px' }, '×');
    closeX.setAttribute('data-led-nodrag', '1');
    head.appendChild(closeX);

    const body = el('div', { padding: '10px 12px', overflowY: 'auto', flex: '1' });
    const totalEl = el('div', { fontSize: '22px', fontWeight: '700', color: '#f0f4fa', letterSpacing: '.3px' }, '—');
    const breakEl = el('div', { fontSize: '11.5px', color: '#93a3b6', marginTop: '4px', lineHeight: '1.6' }, '—');
    const statusEl = el('div', { fontSize: '11px', color: '#9fb0c4', marginTop: '4px' }, '');
    body.appendChild(totalEl); body.appendChild(breakEl); body.appendChild(statusEl);

    // 操作条
    const bar = el('div', { display: 'flex', gap: '6px', margin: '10px 0 8px', flexWrap: 'wrap' });
    const btn = (label, fn) => {
      const b = el('button', {
        background: '#243246', color: '#cfe0f3', border: '1px solid #3b506a', borderRadius: '6px',
        padding: '5px 9px', fontSize: '12px', cursor: 'pointer',
      }, label);
      b.setAttribute('data-led-nodrag', '1');
      onPress(b, fn);
      b.addEventListener('click', (e) => { e.stopPropagation(); });
      return b;
    };
    bar.appendChild(btn('刷新', () => { lastCoinSeen = null; pendingCoinEvents = []; requestAll(0); setTimeout(paint, 1500); }));
    bar.appendChild(btn('导出 CSV', exportCsv));
    bar.appendChild(btn('诊断', openDiag));
    body.appendChild(bar);

    // 店铺保障金设置
    const shopRow = el('div', { display: 'flex', alignItems: 'center', gap: '6px', margin: '2px 0 8px', fontSize: '12px', color: '#9fb0c4' });
    shopRow.appendChild(el('span', {}, '店铺保障金'));
    const shopInp = el('input', {
      width: '88px', background: '#0f141b', color: '#e6edf5', border: '1px solid #33465c', borderRadius: '5px',
      padding: '3px 6px', fontSize: '12px',
    });
    shopInp.type = 'number'; shopInp.min = '0'; shopInp.step = '0.01';
    shopInp.placeholder = '如 500';
    shopInp.setAttribute('data-led-nodrag', '1');
    shopRow.appendChild(shopInp);
    const shopSave = btn('保存', () => {
      const v = num(shopInp.value);
      store.conf.shopManual = v === null ? null : v;
      store.state.shopAuto = null;
      saveStore(); recordPoint(false); paint();
    });
    shopRow.appendChild(shopSave);
    body.appendChild(shopRow);

    const sumEl = el('div', { fontSize: '11px', color: '#7f8ea3', marginBottom: '6px' }, '');
    body.appendChild(sumEl);
    const listEl = el('div', {});
    body.appendChild(listEl);
    panel.appendChild(head); panel.appendChild(body);

    // 诊断弹层
    const diag = el('div', {
      position: 'fixed', display: 'none', left: '50%', top: '50%', transform: 'translate(-50%,-50%)',
      width: '720px', maxWidth: '94vw', height: '70vh', background: '#0f141b', color: '#d8e0ea',
      border: '1px solid #3a4d66', borderRadius: '8px', zIndex: '2147483200', flexDirection: 'column',
      fontFamily: 'Consolas,"Microsoft YaHei",monospace', fontSize: '12px',
    });
    diag.setAttribute('data-iirose-led-diag', '1');
    const dh = el('div', { padding: '8px 10px', background: '#182130', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }, );
    dh.appendChild(el('span', {}, '账本诊断'));
    const dexp = el('span', { cursor: 'pointer', color: '#8fb4e0', padding: '0 8px' }, '导出 JSON');
    dexp.addEventListener('click', exportDiag);
    dh.appendChild(dexp);
    const dx = el('span', { cursor: 'pointer', padding: '0 4px' }, '×');
    dh.appendChild(dx);
    const ta = el('textarea', { flex: '1', background: '#0b1016', color: '#cfe0f3', border: 'none', padding: '8px', resize: 'none', fontFamily: 'inherit', fontSize: '12px' });
    ta.readOnly = true;
    diag.appendChild(dh); diag.appendChild(ta);

    document.body.appendChild(fab);
    document.body.appendChild(panel);
    document.body.appendChild(diag);
    ui = { fab: fab, panel: panel, totalEl: totalEl, breakEl: breakEl, statusEl: statusEl, listEl: listEl, sumEl: sumEl, shopInp: shopInp, diag: diag, diagTa: ta };

    onPress(fab, togglePanel);
    makeDraggable(fab, fab, null, (l, t) => { store.conf.fab = { left: l, top: t }; saveStore(); });
    makeDraggable(panel, head, null, (l, t) => { store.conf.panel = { left: l, top: t }; saveStore(); });
    closeX.addEventListener('click', closePanel);
    dx.addEventListener('click', () => { diag.style.display = 'none'; });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (diag.style.display !== 'none') diag.style.display = 'none'; else closePanel(); } });
    window.addEventListener('resize', onResize);
  }

  function placePanel() {
    if (!ui.panel) return;
    const p = ui.panel;
    p.style.display = 'flex';
    const w = 340, h = p.offsetHeight || 420;
    const want = store.conf.panel ? { left: store.conf.panel.left, top: store.conf.panel.top }
      : { left: (window.innerWidth || 800) - w - 12, top: Math.max(8, Math.min(60, (window.innerHeight || 600) - h - 12)) };
    const pos = clampToViewport(want.left, want.top, w, h);
    p.style.left = pos.left + 'px'; p.style.top = pos.top + 'px';
  }
  function openPanel() { if (!ui.panel) return; placePanel(); paint(); }
  function closePanel() { if (ui.panel) ui.panel.style.display = 'none'; }
  function togglePanel() {
    if (!ui.panel) return;
    if (ui.panel.style.display === 'none' || !ui.panel.style.display) { openPanel(); lastCoinSeen = null; pendingCoinEvents = []; requestAll(0); }
    else closePanel();
  }
  function onResize() {
    try {
      if (ui.fab) { const p = clampToViewport(ui.fab.offsetLeft, ui.fab.offsetTop, FAB_SIZE, FAB_SIZE); ui.fab.style.left = p.left + 'px'; ui.fab.style.top = p.top + 'px'; }
      if (ui.panel && ui.panel.style.display !== 'none') placePanel();
    } catch (e) { }
  }

  function diagText() {
    const c = currentTotal();
    const lines = [];
    lines.push('v' + VERSION + ' · 存储 ' + storageMode + ' · uid=' + (uid || '(未知)') + ' name=' + (username || '(未知)'));
    lines.push('总资产=' + c.total + ' 钞=' + c.coin + ' 存款=' + c.deposit + ' 店铺=' + c.shop + '(净 ' + c.shopNet + ') 欠款=' + c.debt + ' 信用=' + store.state.credit);
    lines.push('entries=' + store.entries.length + ' points=' + store.points.length + ' pending=' + pendingCoinEvents.length + ' lastError=' + (lastError || '(无)'));
    lines.push('hookInstalls=' + hookInstalls + ' seenMail=' + store.seenMail.length);
    lines.push('lastCoinSeen=' + lastCoinSeen);
    if (lastBankRaw) lines.push('bankRaw=' + JSON.stringify(lastBankRaw));
    lines.push('--- 最近 g/f 帧（' + diagFrames.length + '）---');
    for (let i = Math.max(0, diagFrames.length - 12); i < diagFrames.length; i++) lines.push(timeStr(diagFrames[i].t) + ' ' + diagFrames[i].msg.slice(0, 500));
    return lines.join('\n');
  }
  function openDiag() {
    if (!ui.diag) return;
    ui.diag.style.display = 'flex';
    ui.diagTa.value = diagText();
  }
  function exportDiag() {
    try {
      const payload = {
        version: VERSION, at: now(),
        state: store.state, total: currentTotal(), uid: uid, username: username,
        lastCoinSeen: lastCoinSeen, pendingCoinEvents: pendingCoinEvents,
        bankRaw: lastBankRaw, hookInstalls: hookInstalls, seenMail: store.seenMail,
        frames: diagFrames, lastError: lastError, diagText: diagText(),
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'iirose-ledger-diag-' + Date.now() + '.json';
      document.body.appendChild(a); a.click();
      setTimeout(() => { try { URL.revokeObjectURL(a.href); a.remove(); } catch (e) { } }, 500);
    } catch (e) { noteError('导出诊断', e); }
  }
  function exportCsv() {
    const rows = [['时间', '类型', '金额', '对象', '备注', '来源']];
    for (let i = 0; i < store.entries.length; i++) {
      const e = store.entries[i];
      rows.push([dayStr(e.t), e.kind === 'in' ? '收入' : '支出', fmt(e.amount, 2), e.name, e.note.replace(/,/g, '，'), e.via]);
    }
    const csv = '\ufeff' + rows.map((r) => r.map((x) => '"' + String(x).replace(/"/g, '""') + '"').join(',')).join('\r\n');
    try {
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'iirose-ledger-' + new Date().toISOString().slice(0, 10) + '.csv';
      document.body.appendChild(a); a.click();
      setTimeout(() => { try { URL.revokeObjectURL(a.href); a.remove(); } catch (e) { } }, 500);
    } catch (e) { noteError('导出 CSV', e); }
  }

  /* ---- 启动 ---- */
  function boot() {
    if (!document.body) {
      try {
        const ob = new MutationObserver(() => { if (!document.body) return; ob.disconnect(); boot(); });
        ob.observe(document, { childList: true, subtree: true });
      } catch (e) { noteError('等 body', e); }
      return;
    }
    try { loadStore(); buildUi(); }
    catch (e) {
      if (window.__IIROSE_LEDGER__ === api) { try { delete window.__IIROSE_LEDGER__; } catch (_) { window.__IIROSE_LEDGER__ = undefined; } }
      noteError('启动', e); throw e;
    }
    try { window.__IIROSE_LEDGER_INITED__ = true; } catch (e) { }
    try { tryHook(); } catch (e) { noteError('挂接', e); }
    try {
      if (!uid && store.lastUid) uid = store.lastUid;
      if (username || store.lastUname) username = username || store.lastUname;
      migrateOldEntries();
      setTimeout(function () { tryHook(); requestAll(0); }, 1200);
      pollTimer = setInterval(tick, POLL_MS);
      paint();
    } catch (e) { noteError('定时器', e); }
    log('v' + VERSION + ' 已加载（存储 ' + storageMode + '）');
  }
  function whenReady() {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
  }

  api = window.__IIROSE_LEDGER__ = {
    version: VERSION,
    storageMode: storageMode,
    get state() { return Object.assign({}, store.state); },
    get entries() { return store.entries.slice(); },
    get points() { return store.points.slice(); },
    total: currentTotal,
    requestAll: requestAll,
    setShop: function (v) { store.conf.shopManual = num(v); store.state.shopAuto = null; saveStore(); recordPoint(false); paint(); },
    reset: function () {
      const conf = store.conf;
      store = normLedger({ conf: conf });
      lastCoinSeen = null; pendingCoinEvents = []; diagFrames = []; lastBankRaw = null; lastError = '';
      saveStore(); paint();
      requestAll(0);
      return true;
    },
    openPanel: openPanel, closePanel: closePanel,
    diagText: diagText,
    _diag: {
      frames: function () { return diagFrames.slice(); },
      state: function () { return { state: store.state, lastCoinSeen: lastCoinSeen, pending: pendingCoinEvents.slice(), uid: uid, username: username, hookInstalls: hookInstalls, seenMail: store.seenMail.slice(), hooked: !!(hookedSocket && window.socket === hookedSocket) }; },
    },
  };

  whenReady();
})();
