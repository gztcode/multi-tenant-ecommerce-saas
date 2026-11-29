<!--
标题用中文 conventional commits 前缀（feat / fix / docs / refactor / chore / ci …）。
「文档影响」一节必填：删除或留空视为不可合并，只改测试 / CI 也要写一句「仅工程内部，无需文档」。
规则见 docs/development.md「合并前检查：文档与验证」。
-->

## 变更内容

## 为什么

## 影响面（勾选）

- [ ] api
- [ ] 前端：storefront
- [ ] 前端：merchant-admin
- [ ] 前端：platform-admin
- [ ] 数据库迁移
- [ ] 配置与环境变量
- [ ] CI
- [ ] 仅文档

## 文档影响（必填，不许留空）

<!-- 下面两条至少写一条；「不需要更新」也要说明理由，不能空着 -->

- 改了哪些文档：
- 或：为什么这次不需要更新文档：

## 验证

- 本地 CI：`scripts/ci-local.sh` 汇总表（GitHub Actions 不可用时以此为准）
- 其他手工验证：

## 回滚方式
