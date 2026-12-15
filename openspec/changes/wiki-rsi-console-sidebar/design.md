# Design

## Context

控制台当前是单页原生 HTML/CSS/JS：`index.html` 提供四个工作视图的静态容器，`app.js` 在启动时读取 `/api/state` 并渲染盘点、审核、资产树、缺口和演进内容。v0.4 已经把缺口报告和工程师交互接入页面，但这些能力只是顶部标签之一。界面需要在不引入框架、不修改 API、不丢失任何真实 DOM 契约的前提下更换外壳。

原型只提供静态 HTML，且包含 84 分、15 条缺口、8 个候选、随机提交等演示值。设计约束是：视觉结构可以照搬，数据和交互必须继续来自真实工作区。控制台只监听本机，`schedule.mode` 保持 `manual`，`.work` 不被提交。

## Goals / Non-Goals

**Goals:**

- 用左侧分组侧栏和右侧 sticky 顶栏替换顶部标签，让五类工作有稳定入口和当前位置。
- 保持所有真实 DOM 标识、API 调用、审核/申请/回滚/交互流程不变。
- 计数、HEAD、调度模式、缺口数量全部由现有状态和报告推导。
- 支持 820px 以下抽屉导航，桌面和移动端都不横向溢出。
- 旧 hash 和旧入口仍可打开对应视图。

**Non-Goals:**

- 不引入前端框架、构建步骤或新的运行时依赖。
- 不新增、不修改 HTTP API，不改变后端状态模型。
- 不照搬原型中的 mock 数据，不修改 `.work` 基线。
- 不实现新的审核语义、缺口算法或调度行为。

## Decisions

### 1. 保留真实 DOM，替换外层 shell

把 `index.html` 重排为 `.app-shell`（侧栏 + 主区），主区顶部是 `.right-header`，内容区继续放原 `#overview` 和四个 `.workspace-view`。`#inventory-kpis`、`#queue-list`、`#review-detail`、`#atlas-tree`、`#gap-list`、`#interaction-card`、`#history-list`、`#modify-dialog` 等标识原样保留。

这样 `app.js` 的渲染函数几乎不需要重写，CSS 也能继续复用卡片、队列、diff、atlas、gap 和 evolution 样式；风险集中在外壳和事件委托。替代方案是重写模板并为每个视图建立新 DOM，代价高且容易漏掉真实操作，因此不采用。

### 2. 用 NAV_DEFS 作为导航单一事实源

在 `app.js` 增加 `NAV_DEFS`：每个 key 映射 `view`、`overview`、`group`、`label`，以及可选的 `layer`、`opFilter`、`queueFilter`。`navigateTo(navKey)` 统一应用这些字段并重渲染受影响区域；`renderNav()` 只根据 `app.nav` 决定 active 项。

对比“每个按钮一个事件、各自切换”的写法，表驱动可保证新增导航时只改一处，也避免规则冲突页残留上一次的目录筛选。替代方案是用前端 router 库，但项目要求零依赖且只有本地单页，收益不足。

### 3. 计数在客户端从真实状态派生

`renderNav()` 复用已有的 `pages()`、`candidates()`、`healthScore()`、`gapReports()` 和 `app.schedule`，把计算结果写入侧栏徽标；HEAD 取 `app.data.git.head` 前 7 位，模式取 `app.schedule.schedule.mode`。缺失值显示「—」，不伪造 0。

不新增 `/api/nav` 接口，因为所有数据已经在 `/api/state` 和缺口报告中返回，新增接口会扩大契约并造成两份计数来源。

### 4. 面包屑由导航上下文生成

`breadcrumbContext()` 只在选中了具体候选、页面或缺口时追加对象段；「全局盘点与漏斗」作为总览不追加候选路径。点击面包屑的分组/当前项复用 `data-nav` 事件委托，保证 hash、active 和内容同步。

替代方案是使用浏览器历史栈做面包屑，但当前应用没有路由栈，且刷新后需要从 hash 重建；用导航定义更直接、可预测。

### 5. 响应式采用 fixed 抽屉而非压缩侧栏

桌面侧栏固定 248px；宽度不超过 820px 时改为 `position: fixed` 并默认 `translateX(-100%)`，顶栏菜单按钮切换 `.open`。选择导航后关闭抽屉。内容区使用 `min-width: 0` 和可换行网格，避免宽表格/路径撑出横向滚动。

对比“移动端隐藏侧栏并改用下拉选择”，抽屉保留同一套导航层级和计数，用户不必学习第二套交互。

### 6. 旧 hash 通过 LEGACY_VIEW_NAV 映射

初始化时先读 `location.hash`：命中 `NAV_DEFS` 则直接使用，命中旧视图名则映射为对应新导航，未知值回退 `overview-all`。`hashchange` 复用同一解析函数。

这样书签和 README 旧链接不会失效，同时新链接使用更具描述性的导航 key。

## Risks / Trade-offs

- **窄屏内容过宽** → 内容区设置 `min-width: 0`，卡片和 KPI 网格在 960px 以下转单列；在 390px 和 820px 两个视口验收 `scrollWidth`。
- **侧栏计数与后端 counts 不一致** → 徽标明确使用“页面数/候选数/缺口数”等前端口径，并复用现有 `pages()`、`candidates()`、`gapReports()`；验收时与 `/api/state` 对照。
- **面包屑出现过多层级** → 总览不追加候选路径，只有选中对象后才显示第四段。
- **重构破坏真实操作** → 保留原 DOM ID 和 `data-act` 事件委托；新增服务端 HTML 契约断言，浏览器逐项点击审核、资产树、缺口、交互和演进入口。
- **截图与文档过期** → 重新生成 `docs/screenshot-console-*.png`，README 改成分组导航说明，并新增缺口页截图。
