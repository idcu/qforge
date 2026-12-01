# @idcu/core-rich-text

轻量富文本渲染，零依赖。把纯文本数学记号安全地转成 HTML 片段，不做完整 LaTeX / Markdown。

## 语法

| 写法 | 输出 |
|---|---|
| `x^{2}` | `<sup>2</sup>` |
| `a_{n}` | `<sub>n</sub>` |
| `\frac{a}{b}` | 分式（分子/分母 + 分数线，CSS 排版） |
| `\sqrt{x}` / `\sqrt[3]{x}` | 根号（可选指数） |
| `![说明](asset:id)` | 无 `src` 的 `<img data-asset>` 占位 |

花括号必须显式定界；普通文本里的 `^` 与 `_` 原样保留。`\frac` / `\sqrt` 的参数组支持嵌套大括号，未闭合时原样保留。

## 入口

- ESM：`src/index.mjs`
- CJS：`src/index.cjs`（同一份 `src/core.js` 实现）
- 经典脚本：`src/core.js`（挂载 `globalThis.__idcuRichText`）

## API

```js
import { render, toPlain, collectAssets, createRichText } from '@idcu/core-rich-text';

render('x^{2}');                  // 'x<sup>2</sup>'
render('\\frac{a}{b}');           // '<span class="frac">…'
toPlain('\\sqrt[3]{x}');          // '√[3](x)'
collectAssets('![](asset:as123-1)'); // ['as123-1']
```

| 函数 | 说明 |
|---|---|
| `render(text)` | 转义后渲染为安全 HTML；`null` / `undefined` → `''` |
| `toPlain(text)` | 去掉记号得到纯文本；**不转义**，拼 HTML 前调用方自行转义 |
| `collectAssets(...texts)` | 收集去重后的资产 id，保持出现顺序 |
| `createRichText(options)` | 用注入项创建一组渲染函数 |

## 注入项

```js
const rt = createRichText({
  escapeHtml: myEscape,            // 转义函数，默认内置 & < > " '
  assetPrefix: 'asset',            // 资产 id 前缀，同时决定 data-asset 属性名
  classes: {                       // CSS 类名，默认 frac / frac-num / … / rich-img
    frac: 'rt-frac', num: 'rt-num', den: 'rt-den',
    sqrt: 'rt-sqrt', index: 'rt-index', radicand: 'rt-radicand',
    img: 'rt-img'
  }
});
```

`createRichText` 返回 `render` / `toPlain` / `collectAssets` / `escapeHtml` / `SUP_RE` / `SUB_RE` / `ASSET_RE` / `ASSET_ID_RE` / `classes` / `assetPrefix`。

## 限制

- 只覆盖上标、下标、`\frac`、`\sqrt` 与图片占位；不含文字上下标、矩阵、求和号等完整 LaTeX。
- 图片只产出占位，不读取资产存储；`src` 绑定与资产回收由调用方完成。
- `render` 输出中的类名与资产属性名取决于注入项。

来源：qforge `js/utils/rich-text.js`（MIT）。通用渲染与记号解析原样迁移；题目对象扫描（`questionAssetIds`）与 DOM 资产绑定（`hydrate`）属于消费方业务/视图逻辑，未纳入本模块。
