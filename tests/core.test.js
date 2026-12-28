/* 账本核心纯函数单测：正则抽 src 的 #region CORE 进 vm 跑真源码 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'iirose-ledger.js'), 'utf8');
const m = src.match(/\/\/ #region CORE([\s\S]*?)\/\/ #endregion CORE/);
if (!m) { console.error('找不到 CORE 区域'); process.exit(1); }
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(m[1], sandbox);

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra !== undefined ? '  → ' + extra : '')); }
}

console.log('-- 余额 --');
ok('余额回包解析', JSON.stringify(sandbox.parseBalanceReply('`$19.691')) === '{"coin":19.691}');
ok('余额非回包返回 null', sandbox.parseBalanceReply('=$') === null);
ok('余额带空格也能解析', sandbox.parseBalanceReply('`$ 12.5').coin === 12.5);

console.log('-- 银行 --');
const bk = sandbox.parseBankReply('>$4823882.474"2987.0952051803"0 0"12 0"19.691"0 0.0123"160');
ok('银行回包不是 null', !!bk);
ok('银行 deposit=12', bk && bk.deposit === 12);
ok('银行 balance=19.691', bk && bk.balance === 19.691);
ok('银行 raw 留存', bk && Array.isArray(bk.raw) && bk.raw.length === 7);

console.log('-- 资料卡 --');
function prof(vals) {
  const p = new Array(43).fill('0');
  p[0] = '1'; p[17] = vals.money; p[32] = vals.credit; p[33] = vals.deposit; p[34] = vals.debt;
  return '+' + p.join('"');
}
const pr = sandbox.parseProfileReply(prof({ money: '123.45', credit: '88', deposit: '500.5', debt: '20' }));
ok('资料卡 money', pr && pr.money === 123.45);
ok('资料卡 deposit', pr && pr.deposit === 500.5);
ok('资料卡 debt', pr && pr.debt === 20);
ok('资料卡 credit', pr && pr.credit === 88);
ok('非完整资料返回 null', sandbox.parseProfileReply('+0"x"') === null);

console.log('-- 自身信息 --');
ok('自身信息解析 uid/username', (() => {
  const p = new Array(20).fill(''); p[0] = '北海'; p[14] = '612345abc';
  const r = sandbox.parseSelfInfo('$?1"' + p.join('"'));
  return r && r.username === '北海' && r.uid === '612345abc';
})());

console.log('-- 信箱转账帧 --');
const mail = sandbox.parseMailFrame('@*anata baka？>cartoon/600264>2>\'$2 给你的>>1762613420>d28ad2');
ok('信箱收入 1 条', mail.length === 1, JSON.stringify(mail));
ok('信箱收入名字', mail[0] && mail[0].name === 'anata baka？', mail[0] && mail[0].name);
ok('信箱收入金额 2', mail[0] && mail[0].amount === 2);
ok('信箱收入备注', mail[0] && mail[0].note === '给你的', mail[0] && mail[0].note);
ok('信箱时间转毫秒', mail[0] && mail[0].ts === 1762613420 * 1000);
const mail2 = sandbox.parseMailFrame('@*Night cruise>http://r.iirose.com/i/x.png\'$1>>1790402429>ffffef');
ok('6 格真机帧也认', mail2.length === 1 && mail2[0].amount === 1 && mail2[0].name === 'Night cruise');
ok('点赞记录不当收入', sandbox.parseMailFrame('@*小明>a>1>\'* 赞>>1762613420>ffffff').length === 0);
ok('站级公告不误判', sandbox.parseMailFrame('@*公告文本>内容>内容').length === 0);

console.log('-- 转账支出 --');
const out = sandbox.parseTransferOut('+${"g":"68af217fea585","c":10,"m":"奶茶"}');
ok('支出 uid', out && out.uid === '68af217fea585');
ok('支出金额', out && out.amount === 10);
ok('支出备注', out && out.note === '奶茶');
ok('无备注转账', (() => { const x = sandbox.parseTransferOut('+${"g":"u1","c":2}'); return x && x.amount === 2 && x.note === ''; })());
ok('非法 JSON 返回 null', sandbox.parseTransferOut('+${bad') === null);

console.log('-- 总资产公式 --');
const T1 = sandbox.calcTotal({ coin: 100, deposit: 200, shop: 500, debt: 0 });
ok('无加成的店铺保障金 500 净值为 0', T1.shopNet === 0 && T1.total === 300, JSON.stringify(T1));
const T2 = sandbox.calcTotal({ coin: 100, deposit: 200, shop: 800, debt: 50 });
ok('店铺 800 → 净 300；扣欠款', T2.shopNet === 300 && T2.total === 550, JSON.stringify(T2));
const T3 = sandbox.calcTotal({ coin: 10, deposit: 0, shop: 0, debt: 0 });
ok('无店铺按 0', T3.total === 10);
const T4 = sandbox.calcTotal({ coin: 0, deposit: 0, shop: null, debt: 30 });
ok('只有欠款为负', T4.total === -30);
ok('信用不进总资产', (() => {
  const a = sandbox.calcTotal({ coin: 1, credit: 0 });
  const b = sandbox.calcTotal({ coin: 1, credit: 999 });
  return a.total === b.total && a.total === 1;
})());

console.log('-- 状态与账本归一 --');
const st = sandbox.mergeState({ coin: 1 }, { deposit: 2, debt: 3, credit: 99, shop: 500 });
ok('mergeState 合并', st.coin === 1 && st.deposit === 2 && st.debt === 3 && st.credit === 99 && st.shop === 500);
const led = sandbox.normLedger({ entries: [{ t: 1, amount: 2, kind: 'in' }], points: [{ t: 1, total: 3 }], startAt: 123, conf: { shopManual: 600 } });
ok('normLedger 保留条目', led.entries.length === 1 && led.points.length === 1 && led.startAt === 123);
ok('normLedger 配置店铺值', led.conf.shopManual === 600);
const led2 = sandbox.normLedger(null);
ok('空账本默认值', led2.v === 1 && led2.entries.length === 0 && led2.conf.shopManual === null);

console.log('=== 结果: ' + pass + ' PASS / ' + fail + ' FAIL ===');
process.exit(fail ? 1 : 0);
