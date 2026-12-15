# Tasks

## 1. 应用外壳与导航

- [x] 1.1 把 `index.html` 重排为 `.app-shell`（248px 侧栏 + 主内容区 + sticky 顶栏），建立五组导航并保留 `#inventory-kpis`、`#queue-list`、`#review-detail`、`#atlas-tree`、`#gap-list`、`#interaction-card`、`#history-list`、`#modify-dialog` 等真实 DOM；验证 `app.js` 引用的静态 ID 均存在且首页无 page error
- [x] 1.2 在 `app.js` 增加 `NAV_DEFS` 与 `LEGACY_VIEW_NAV`，把导航 key 映射到 `view`、页面层级、`operation` 过滤和队列状态；验证 `#review`、`#atlas`、`#gaps`、`#evolution` 与未知 hash 均能落到对应视图或回退总览
- [x] 1.3 实现 `renderNav()`，从 `pages()`、`candidates()`、`healthScore()`、`gapReports()`、Git HEAD 和 `app.schedule` 计算真实徽标；验证 16 个活跃页、5 条缺口、0 条交互、手动模式与 `9ca780e` 等显示值和工作区状态一致，缺失时显示「—」
- [x] 1.4 实现 `navigateTo()` 与队列/漏斗/资产树/缺口刷新联动，清除不适用的筛选；验证「规则冲突」只显示 4 条 `ADD_CONFLICT` 候选，切到资产树后不残留 operation 过滤

## 2. 面包屑与响应式

- [x] 2.1 实现 `renderBreadcrumb()`：总览只显示「知识库盘点 › 全局盘点与漏斗」，知识资产树选中 `wiki/index.md` 时追加页面路径，缺口页追加选中 gap，分组与当前项可点击回跳；验证 description 不出现候选路径串入总览
- [x] 2.2 在 `style.css` 增加桌面侧栏、顶栏、导航计数和 820px 以下抽屉样式；验证 390px 宽视口侧栏默认移出屏幕、菜单打开后侧栏 x=0、选择导航后关闭，`document.documentElement.scrollWidth <= innerWidth`
- [x] 2.3 保留「缺口与交互」独立分组、提问/追问沙箱和备注捕获入口；验证侧栏高亮「知识缺口报告」「工程师交互」，交互计数为 0，缺口卡片和表单仍可渲染

## 3. 既有治理行为回归

- [x] 3.1 复跑审核队列、diff/门禁详情、批准/驳回/修改弹窗与画像资产树点击；验证所有 `data-act` 事件委托仍有效，审核写操作没有被界面重构绕过
- [x] 3.2 在 `tests/server.test.mjs` 增加静态页契约断言，覆盖「缺口与交互」、`data-nav="gaps-report"` 和 `id="breadcrumb"`；验证 `npm test` 中 HTTP 控制台测试通过
- [x] 3.3 更新 `README.md` 的控制台章节为分组侧栏 + 面包屑说明，重新生成 review/atlas/gaps/evolution 四张真实截图；验证 README 图片路径存在且不再描述顶部标签页

## 4. 集成验证与交付

- [x] 4.1 运行 `node --check src/ui/app.js`、`npm test` 与 `openspec validate --all --strict`；验证 app.js 语法通过、46 项测试全通过、OpenSpec 变更与能力校验通过
- [x] 4.2 浏览器验收桌面 1264px 与移动 390px：逐项点击五组导航、检查面包屑、缺口报告、Git 时间轴、扫描计划和交互卡片；验证无 page error / console error，无横向溢出
- [x] 4.3 清理浏览器验收产生的交互、实时缺口和临时截图，复核 `.work` 回到 16 页、5 条缺口、15 个候选、2 个待审、0 条交互、0 条实时缺口，`schedule.mode=manual`，`git status` 只包含本变更预期文件
- [x] 4.4 提交 `src/ui`、测试、截图、README 与本 OpenSpec 文档并推送 `origin/main`；验证 `git status -sb` 显示工作区干净且本地与远端同步

## Workflow follow-up

- 本变更实现已完成并通过验证，归档时把 `review-console` 的增量需求合并到主规格。
- 归档前复核 `.work` 没有遗留交互、实时缺口或非 `manual` 调度配置。
