# @idcu/core-base64

Base64 与 URL-safe 编解码，零依赖。字节级操作：输入 `Uint8Array` / `ArrayBuffer` / 带 `byteOffset` 的视图，输出标准 Base64 或解码后的 `Uint8Array`。浏览器与 Node 均可用。

## 入口

- ESM：`src/index.mjs`
- CJS：`src/index.cjs`（同一份 `src/core.js` 实现）
- 经典脚本：`src/core.js`（挂载 `globalThis.__idcuBase64`）

## API

```js
import { encodeBytes, decodeToBytes, toUrlSafe, fromUrlSafe, createBase64 } from '@idcu/core-base64';

encodeBytes(new Uint8Array([104, 105]));   // 'aGk='
decodeToBytes('aGk=');                      // Uint8Array [104, 105]
toUrlSafe('+w==');                          // '-w'
fromUrlSafe('-w');                          // '+w=='
```

| 函数 | 说明 |
|---|---|
| `encodeBytes(bytes)` | 字节 → 标准 Base64（含补位 `=`）；非字节输入按空数组处理 |
| `decodeToBytes(b64)` | 标准 Base64 → `Uint8Array`；容忍省略补位与空白；非法字符/长度抛错 |
| `toUrlSafe(b64)` | `+` `/` → `-` `_`，去掉补位 `=` |
| `fromUrlSafe(s)` | URL-safe → 标准 Base64（回填补位） |
| `createBase64(env)` | 用注入的 `{ Buffer, btoa, atob }` 创建一组函数；显式传 `null` 关闭某一实现 |

## 原生能力注入

默认实现按环境选择：

- 存在 `Buffer` → 编解码走 `Buffer`，输出与 `Buffer.toString('base64')` 逐字节一致；
- 否则编码走分块 `btoa`（每块 0x8000 字节，避免大输入栈溢出），解码走 `atob`；
- 两种实现都缺失时抛出明确的错误信息。

需要固定或替换实现时（例如浏览器分支一致性测试、受限运行时）：

```js
const browserLike = createBase64({ Buffer: null, btoa, atob });
```

## 限制

- 只处理字节，不做文本编码转换；字符串请先经 `TextEncoder`。
- 解码只接受标准 Base64 字母表（`A-Za-z0-9+/`）与最多两个补位 `=`。
- 不提供流式接口。

来源：qforge `js/utils/base64.js`（MIT），保持原函数名、错误语义与 URL-safe 行为不变。
