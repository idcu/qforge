# samples/ 来源与授权说明（L-31）

本目录的文件都是**导入器回归夹具**（README 目录树里写的是「各格式导入样例（兼作 CI 真实夹具）」），
不是应用运行必需的数据。按来源分两类：

## 1. 合成夹具（`示例-*`、`samples/anki/示例-*`）

由脚本或既有模块生成，可重建：

| 文件 | 生成方式 |
|---|---|
| `samples/anki/*.apkg` | `samples/anki/gen_fixtures.py`（Latest / Legacy1 / Legacy2 / UTF16 / 坏库 / 损坏 / 深分页） |
| `示例-标准JSON.json`、`示例-Markdown导入.md` | 手写 + 导出器产出（Markdown 由导出器生成，自身可往返验证，见 `docs/changelog/part-14.md`） |
| `示例-材料题.{json,md,docx,csv,xlsx}`、`示例-表格导入.{csv,xlsx}`、`示例-多工作表.xlsx` | `gen_fixtures.py` / 手工构造（见 `docs/changelog/part-17.md`） |
| `示例-文档导入.docx`、`示例-文档导入-含图.docx` | 最小 OOXML 手写包 + `gen_fixtures.py --docx-image` |
| `示例-文档导入-WPS回环.docx` | WPS 另存回环产出的真机包（验证真实 Office 生态文档） |

## 2. 真实题库（`原始-*`、`真实-*`）

| 文件 | 说明 |
|---|---|
| `真实-541题-背题模式.json`、`真实-541题-分类.json` | 真实题库导出（背题模式 / 分类导出），`docs/changelog/part-13.md` 起入库 |
| `原始-物业题库-538题.json` | 由 541 题按 contentHash 去重并用分类回填得到（`docs/changelog/part-14.md`） |
| `原始-问卷星-物业管理师-425题.json`、`原始-问卷星-物业管理师技能操作-30题.json` | 问卷星导出的原始题库 |
| `真实-多列解题思路-次北固山下.{json,csv,xlsx}` | 同一题集的多格式导出（多列解析字段回归） |

**授权状态**：以上真实题库由本项目的使用者自行整理/导出，仓库内**没有**附带题源授权文件。
它们当前只用于本地与 CI 的导入器回归（`scripts/smoke-test.mjs`、`scripts/bench.mjs` 在仓外原始文件
缺失时回退读取 `samples/真实-541题-*.json`，见 `docs/changelog/part-15.md`）。

- 若要把本仓库**公开发布或对外分发**：请先确认题源授权；无法确认时，删除上表中的真实题库文件，
  并同时提供替代夹具——否则 smoke/bench 的大库回退路径会失效（这是删除的前置条件，不是可选步骤）。
- 本目录**未逐题审读**：真实题源可能夹带与题目无关的文本。发现隐私或侵权内容时，直接删除对应文件，
  再按上一条补替代夹具。
