# iirose 账本（iirose-ledger）

在 iirose（蔷薇花园）页面里记录自己的总资产变化和收支流水。

- 总资产 = 金钱 + 存款 + max(0, 店铺保障金 − 500) − 欠款；信用不记入资产
- 变动记录：余额/存款/店铺保障金变化时记一个资产点
- 流水：收到的转账/打赏（读信箱 `@*` 帧）自动记收入；自己转出的（`+$` 帧）自动记支出；余额对不上的变动记为「未归因」
- 数据只存在本机浏览器，不上报、不代替你操作账务

> **作者**：[@Northseacaviar](https://github.com/Northseacaviar)

## 安装

在 iirose 页面注入（终端 `js -s` 开开关 → `js` 粘贴地址）：

```
https://cdn.jsdelivr.net/gh/Northseacaviar/iirose-ledger/loader.js
```

## 用法

右下角「账」悬浮球点开面板：

- 顶部：总资产与构成（钞 / 存款 / 店铺保障金净额 / 欠款 / 信用）
- 店铺保障金：`店铺保障金` 输入框填当前数值后点「保存」（最低 500，净值 = 值 − 500）
- 流水列表：最近 40 笔（时间 / 金额 / 对象 / 备注 / 来源）
- 按钮：刷新（立即重新查询）、导出 CSV、诊断

排障：控制台 `__IIROSE_LEDGER__.version`、`__IIROSE_LEDGER__.diagText()`。

## 自测

```bash
node tests/core.test.js
```
