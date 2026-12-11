# 待发版变更（暂存）

`CHANGELOG.md` 是随包文件：在已发布的 tag 之后改它，`scripts/verify-release.mjs` 会正确地
报「tag 之后改动了发布内容」。上一个版本发布之后积压的入口条目因此暂存在这里
（`docs/*.md` 不进发布包），发版时并入 `CHANGELOG.md` 的 `## X.Y.Z` 一节，然后删除本文件。
约定见 `RELEASING.md` 第 3 步。

---

## 未定版本

### Fixes

#### 模型面板的保存栏按钮贴到页面底边，与账号面板不一致

**症状。** 4.19.18 让「模型」面板的保存栏常驻底部之后，它的「鼓励一下 ★ / 放弃修改 / 保存」
直接压在可视底边上；隔壁「账号」面板的同一排按钮下方却留着一截空隙。同一张卡片、同一个高度，
两种收尾，看起来仍然像没对齐。

**根因。** 两个保存栏的内边距不对称。账号栏那条规则带 `padding-bottom: 12px`（吸底后按钮下方
留出的就是它），模型栏那条只写了 `padding-top: 12px`。

**修法。** 在 `.dsm-trae-section .dsm-trae-usage .dsm-trae-model-actions` 上补
`padding-bottom: 12px`，与账号栏对齐。不改偏移、不改结构。

**测试。** `tests/card-panels.spec.tsx` 的 sticky 用例加第四条断言钉住这个声明。变异验证：
撤掉它，该用例变红（1 failed | 15 passed）。

实测（无头 Edge，1000×900，滚到底，同一视口）：

```text
                      bar.top–bottom   buttons.top–bottom   buttons→bar.bottom
账号面板                   743–800           756–788                12px
模型面板（修复前）          743–800           756–788                 0
模型面板（修复后）          743–800           756–788                12px
```
