/**
 * TMD - 轻量跨平台 Markdown 所见即所得编辑器
 *
 * 应用启动入口：纯装配——hooks/上下文注入、快捷键、菜单回调、侧边栏切换。
 * 各领域逻辑分居 editor-core / tabs / files / settings / autosave / theme /
 * store / findbar 等模块。
 *
 * 渲染层不含任何 Node/Electron API——系统能力统一经 src/native.ts 的
 * 受控接口访问，保证同一份代码可同时运行在桌面壳与浏览器中。
 *
 * @author chiangyang
 */
import '@milkdown/kit/prose/view/style/prosemirror.css'
import 'katex/dist/katex.min.css'
import './style.css'

import { setMermaidTheme } from './mermaid'
import { insertToc } from './toc'
import { openFindBar, closeFindBar, wireFindBar } from './findbar'
import { collectOutline, renderOutline } from './outline'
import { native } from './native'
import { t, applyDomTexts, menuLabels, getLocale } from './i18n'
import { setImagePasteContext } from './paste-image'
import { applyTheme } from './theme'
import { restoreThemeStyles, restoreFileTheme } from './theme-presets'
import {
  activeTab,
  getActiveTabId,
  setActiveTabId,
  hasDirty,
  getActiveBaseDir,
  newTab,
  renderTabs,
  closeTab,
  nextUntitledName,
  createNewTab,
  updateTitle,
  markDirty,
  syncDirtyWith,
  onTitleChanged,
} from './tabs'
import {
  openDocument,
  openFolder,
  openPath,
  saveDocument,
  renderFilesSidebar,
  clearRecentDocuments,
  clearFolderEntries,
  initFileWatcherBridge,
  initActiveFileHighlight,
  initDirWatcherBridge,
  closeFolderMenu,
  showToast,
} from './files'
import { wireFileChanged } from './external-change'
import { wireDragDrop } from './dragdrop'
import { applyFormatAction, wireLinkBar, closeLinkBar } from './format'
import { runClipboardCommand, wireContextMenu, closeContextMenu } from './context-menu'
import { closeAiBubble, initAiBubble, openAiBubble, startAiAction } from './ai-popover'
import { AI_ACTIONS } from './ai-actions'
import { focusAiChatInput, wireAiChat } from './ai-chat'
import { isAiEnabled } from './ai'
import { wireTabMenu, closeTabMenu } from './tab-menu'
import { setLinkNavContext, wireLinkNav } from './link-nav'
import { setWikilinkContext, type WikiResolution } from './wikilink'
import { ensureWikiIndex, resolveWikiTarget, setWikilinkRootsProvider } from './wikilink-index'
import { openQuickSwitch, closeQuickSwitch, wireQuickSwitch } from './quick-switch'
import {
  registerCommands,
  openCommandPalette,
  closeCommandPalette,
  wireCommandPalette,
  type CommandItem,
} from './command-palette'
import { openSearch, closeSearch, wireSearch } from './search'
import { wireSplit } from './split'
import { openHistory, wireHistory } from './history'
import { closeBacklinks, openBacklinks, toggleBacklinks, wireBacklinks } from './backlinks'
import { closeGraph, openGraph, toggleGraph, wireGraph } from './graph'
import {
  closeLocalGraph,
  notifyLocalGraphDocChanged,
  refreshLocalGraph,
  wireLocalGraph,
} from './local-graph'
import { wireTableToolbar } from './table-toolbar'
import { normalizeEmptyTableCells } from './table-markdown'
import {
  mountEditor,
  currentMarkdown,
  replaceEditor,
  setSourceMode,
  setViewMode,
  getViewMode,
  updateWordCount,
  getPmView,
  isSourceMode,
  canEditWysiwyg,
  editCommand,
  setEditorHooks,
  flushMarkdownSync,
  jumpToHeading,
} from './editor-core'
import { toggleFullscreen, wireMenubar } from './menubar'
import { initAutosave, isAutosaveOn, setAutosaveOn, stopAutosave } from './autosave'
import {
  openSettings,
  closeSettings,
  wireSettings,
  getCurrentImageStrategy,
  applySourceLineNumbers,
  applySpellcheck,
} from './settings'
import { applyTypography } from './typography'
import { wireFontZoom } from './font-zoom'
import { applyWritingModes, wireTypewriter } from './writing-modes'
import {
  saveDoc,
  loadDoc,
  clearDoc,
  getTheme,
  recentList,
  getSidebarWidth,
  setSidebarWidth,
  folderList,
} from './store'
import {
  loadShortcuts,
  eventToAccelerator,
  isSameAccelerator,
  formatAccelerator,
  onShortcutsChanged,
} from './shortcuts'
import { installErrorReport } from './error-report'
import { installStaticPartials } from './templates'
import { mountIcons } from './icons'
import { initStatusBar } from './statusbar'

// ---------------------------------------------------------------------------
// 应用常量
// ---------------------------------------------------------------------------

/** 首次启动（无本地文档）时展示的初始内容（空文档，由用户自行输入） */
const DEMO_DOC = ''

// ---------------------------------------------------------------------------
// 导出懒加载
// ---------------------------------------------------------------------------

/**
 * 导出动作入口：动态加载导出模块后再执行。
 *
 * 导出管线（export.ts → export-doc.ts）带 markdown-it / KaTeX 等约 1.5MB 的
 * 重型依赖，而导出是低频动作——静态引用会让主窗口启动即解析整段代码（打包
 * 产物对 export 分包 modulepreload）。改为点击导出菜单时才拉起，主窗口启动
 * 不加载；单测仍可静态 import './export'，不受影响。
 */
function runExport(run: (m: typeof import('./export')) => unknown) {
  // 动态导入失败（分包缺失）或导出执行异常时给出提示：
  // 原先的 void import().then(run) 只会产生一个未捕获的 rejection，用户看不到任何反馈
  void import('./export').then(run).catch((err) => {
    console.error('[tmd] 导出失败', err)
    showToast(t('menu.failed'))
  })
}

// ---------------------------------------------------------------------------
// 侧边栏
// ---------------------------------------------------------------------------

/** 关闭 ⋯ 溢出菜单 */
function closeMoreMenu() {
  const menu = document.getElementById('more-menu')
  if (menu) menu.hidden = true
}

/**
 * ⋯ 溢出菜单弹出时对齐到触发按钮下方：Mac 上 ⋯ 按钮靠右，菜单右缘与按钮右缘对齐；
 * Windows 上 ⋯ 按钮靠左，菜单左缘与按钮左缘对齐（原先固定贴窗口边缘，
 * Mac 上 ⋯ 按钮并不在最右，菜单会向右偏出一段）。
 * 两侧偏移互斥写入并清掉另一侧：left / right 同时有值会把菜单横向撑满
 */
function positionMoreMenu(menu: HTMLElement, btn: HTMLElement) {
  const btnRect = btn.getBoundingClientRect()
  menu.style.top = `${Math.round(btnRect.bottom + 4)}px`
  if (document.documentElement.classList.contains('win')) {
    menu.style.right = ''
    menu.style.left = `${Math.round(btnRect.left)}px`
  } else {
    menu.style.left = ''
    menu.style.right = `${Math.round(window.innerWidth - btnRect.right)}px`
  }
}

/**
 * 快捷键提示：⋯ 溢出菜单与窗口内菜单栏的条目以 data-shortcut-action（快捷键配置里的
 * 动作名）或 data-shortcut（固定组合键）声明，这里按当前配置填充到条目右侧的 .shortcut。
 * 用户在设置里改键 / 恢复默认后经 onShortcutsChanged 重新填充。
 */
function refreshMenuShortcuts() {
  const shortcuts = loadShortcuts()
  document
    .querySelectorAll<HTMLElement>('#more-menu .menu-item, #menubar-popups .menu-item')
    .forEach((item) => {
      const action = item.dataset.shortcutAction
      const acc = action ? shortcuts[action] : item.dataset.shortcut
      if (!acc) return
      let hint = item.querySelector('.shortcut')
      if (!hint) {
        hint = document.createElement('span')
        hint.className = 'shortcut'
        item.appendChild(hint)
      }
      hint.textContent = formatAccelerator(acc)
    })
}

/**
 * 文件名对到窗口正中。
 *
 * 两侧按钮簇宽度不等（Mac 左簇只有侧边栏开关、右簇是视图切换 / 主题 / ⋯；Windows 左簇
 * 还含窗口内菜单栏、右簇多出窗口控制），flex 只能做到「两簇之间居中」，实测 Mac 偏左
 * 39px、Windows 偏右 157px。这里量出两簇的实际边界，给标题补对称内边距，把文字对到
 * 窗口中线；可用宽度仍是两簇之间的剩余空间，长名字照旧在中间截断。
 *
 * 窗口缩放由工具栏宽度变化触发；语言切换改变菜单栏标签宽度，两簇尺寸随之变化——
 * 观察两簇的 ResizeObserver 覆盖这两种情况（补内边距不改变两簇尺寸，不会自激）。
 */
function centerWindowTitle() {
  const title = document.getElementById('win-title')
  const left = document.querySelector('.toolbar-left')
  const end = document.querySelector('.toolbar-end')
  if (!title || !left || !end) return
  const spanLeft = left.getBoundingClientRect().right
  const spanRight = end.getBoundingClientRect().left
  const offset = window.innerWidth / 2 - (spanLeft + spanRight) / 2
  title.style.paddingLeft = offset > 0 ? `${Math.round(offset * 2)}px` : ''
  title.style.paddingRight = offset < 0 ? `${Math.round(-offset * 2)}px` : ''
}

/**
 * 分屏开关：在「左右分屏」与「所见即所得」之间切换。
 * 与源码模式是同一份视图状态（editor-core 的三态），故互斥——分屏中再按一次
 * 源码模式键会切到纯源码，而不是叠加。
 */
function toggleSplitView() {
  setViewMode(getViewMode() === 'split' ? 'wysiwyg' : 'split')
}

/** 侧边栏标签页：四个互斥面板由侧边栏内的标签条切换 */
type SidebarTab = 'outline' | 'files' | 'relations' | 'ai'

/** 侧边栏标签页 → 面板 DOM id */
const SIDEBAR_PANEL_IDS: Record<SidebarTab, string> = {
  outline: 'outline-panel',
  files: 'files-panel',
  relations: 'relations-panel',
  ai: 'ai-panel',
}

/** 上次显示的标签页：工具栏开关不带目标时回到这里（不持久化，启动默认大纲） */
let lastSidebarTab: SidebarTab = 'outline'

/** 当前显示的侧边栏标签页；侧边栏收起时为 null */
function activeSidebarTab(): SidebarTab | null {
  if (document.getElementById('sidebar')?.hidden) return null
  for (const [tab, id] of Object.entries(SIDEBAR_PANEL_IDS)) {
    if (!document.getElementById(id)?.hidden) return tab as SidebarTab
  }
  return null
}

/**
 * 切换侧边栏。
 * - 不带参数（工具栏开关）：收起 ↔ 展开到上次的标签页
 * - 带参数（⋯ 菜单 / 快捷键 / 命令面板）：该标签页已显示则收起，否则切换过去
 *
 * 此前四个面板各有入口（顶栏两个按钮 + ⋯ 菜单），且各自直接改 hidden，
 * 按钮状态与侧边栏实际显示容易对不上；现在显示状态只在这里改，经
 * syncSidebarState 同步到工具栏开关与标签条
 */
function toggleSidebar(which?: SidebarTab) {
  if (activeSidebarTab() === (which ?? lastSidebarTab)) closeSidebar()
  else showSidebarTab(which ?? lastSidebarTab)
}

/** 展开侧边栏并显示指定标签页 */
function showSidebarTab(tab: SidebarTab) {
  const previous = activeSidebarTab()
  // 离开局部图谱时停止力导向模拟。closeLocalGraph 会连带收起侧边栏，
  // 所以先调它，再由下面的逻辑重设显示状态
  if (previous === 'relations' && tab !== 'relations') closeLocalGraph()
  for (const [name, id] of Object.entries(SIDEBAR_PANEL_IDS)) {
    const panel = document.getElementById(id)
    if (panel) panel.hidden = name !== tab
  }
  const sidebar = document.getElementById('sidebar')
  if (sidebar) sidebar.hidden = false
  lastSidebarTab = tab
  syncSidebarState()
  // 展开大纲时立即刷新一次：大纲改为低优拍点刷新后，展开瞬间可能带着
  // 上一次收起以来的陈旧内容
  if (tab === 'outline') refreshOutline()
  if (tab === 'relations') void refreshLocalGraph()
  // 展开问答面板时聚焦输入框，直接可输入
  if (tab === 'ai') focusAiChatInput()
}

/** 收起侧边栏（上次显示的标签页保持不变） */
function closeSidebar() {
  if (activeSidebarTab() === 'relations') {
    closeLocalGraph()
  } else {
    const sidebar = document.getElementById('sidebar')
    if (sidebar) sidebar.hidden = true
  }
  syncSidebarState()
}

/**
 * 把侧边栏的显示状态同步到工具栏开关（aria-pressed）与标签条
 * （aria-selected + 漫游 tabindex：只有选中项在 Tab 序列里，方向键在标签间移动）
 */
function syncSidebarState() {
  const current = activeSidebarTab()
  document
    .getElementById('sidebar-toggle-btn')
    ?.setAttribute('aria-pressed', String(current !== null))
  document.querySelectorAll<HTMLButtonElement>('[data-sidebar-tab]').forEach((tab) => {
    const active = tab.dataset.sidebarTab === current
    tab.setAttribute('aria-selected', String(active))
    tab.tabIndex = active ? 0 : -1
  })
}

/** 标签条事件：点击切换；← → 在可见标签间移动并切换（tablist 的键盘约定） */
function wireSidebarTabs() {
  const tablist = document.querySelector<HTMLElement>('.sidebar-tabs')
  if (!tablist) return
  tablist.addEventListener('click', (e) => {
    const tab = (e.target as Element).closest<HTMLButtonElement>('[data-sidebar-tab]')
    if (tab?.dataset.sidebarTab) showSidebarTab(tab.dataset.sidebarTab as SidebarTab)
  })
  tablist.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[data-sidebar-tab]')].filter(
      (btn) => !btn.hidden,
    )
    const idx = tabs.findIndex((btn) => btn.getAttribute('aria-selected') === 'true')
    if (idx < 0 || tabs.length < 2) return
    e.preventDefault()
    // 循环移动：← 从第一个回到最后一个
    const step = e.key === 'ArrowRight' ? 1 : tabs.length - 1
    const next = tabs[(idx + step) % tabs.length]
    showSidebarTab(next.dataset.sidebarTab as SidebarTab)
    next.focus()
  })
}

/** 按当前文档重建大纲（面板不可见时跳过；编辑期间由低优拍点驱动） */
function refreshOutline() {
  const sidebar = document.getElementById('sidebar')
  const outlinePanel = document.getElementById('outline-panel')
  const list = document.getElementById('outline-list')
  const view = getPmView()
  if (!list || !view || sidebar?.hidden || outlinePanel?.hidden) return
  renderOutline(list, collectOutline(view.state.doc), view)
}

// ---------------------------------------------------------------------------
// 侧边栏分隔条：拖拽调整侧边栏与编辑区的宽度分配
// ---------------------------------------------------------------------------

/** 侧边栏宽度上下限：再窄内容挤成一列、再宽编辑区没剩几列 */
const SIDEBAR_MIN_WIDTH = 180
const SIDEBAR_MAX_WIDTH = 480
/** 窗口变窄时的兜底：编辑区至少保留的宽度 */
const EDITOR_MIN_WIDTH = 320

function clampSidebarWidth(width: number): number {
  const max = Math.max(SIDEBAR_MIN_WIDTH, window.innerWidth - EDITOR_MIN_WIDTH)
  return Math.min(SIDEBAR_MAX_WIDTH, max, Math.max(SIDEBAR_MIN_WIDTH, width))
}

/** 把宽度写到侧边栏（CSS 里的 250px 仅为未装配时的兜底） */
function applySidebarWidth(width: number) {
  document.getElementById('sidebar')?.style.setProperty('width', `${width}px`)
}

/**
 * 分隔条拖拽调宽，双击恢复默认 250px，宽度持久化。
 * 鼠标事件挂在 document 上（拖出 5px 热区不丢），与 split.ts 同一套模式。
 */
function wireSidebarResize() {
  const sidebar = document.getElementById('sidebar')
  const resizer = document.getElementById('sidebar-resizer')
  if (!sidebar || !resizer) return
  applySidebarWidth(clampSidebarWidth(getSidebarWidth()))

  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault()
    resizer.classList.add('dragging')
    const left = sidebar.getBoundingClientRect().left
    const onMove = (ev: MouseEvent) => {
      applySidebarWidth(clampSidebarWidth(ev.clientX - left))
    }
    const onUp = () => {
      resizer.classList.remove('dragging')
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      const width = Number.parseFloat(sidebar.style.width)
      if (Number.isFinite(width)) setSidebarWidth(width)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  })

  // 双击复位：回到默认宽度（同样走持久化，下次启动仍是默认值）
  resizer.addEventListener('dblclick', () => {
    applySidebarWidth(250)
    setSidebarWidth(250)
  })

  // 窗口收窄时重新钳制，避免侧边栏把编辑区挤没
  window.addEventListener('resize', () => {
    applySidebarWidth(
      clampSidebarWidth(Number.parseFloat(sidebar.style.width) || getSidebarWidth()),
    )
  })
}

// ---------------------------------------------------------------------------
// 启动与全局装配
// ---------------------------------------------------------------------------

/** 双链点击跟随：打开目标文档（标题锚在打开后定位）；未解析/多同名 toast 提示 */
async function followWikilink(target: string, heading: string, res: WikiResolution): Promise<void> {
  if (res.kind === 'pending') {
    // 索引未就绪：等扫描完成后按最新结果重试一次（仍是 pending 则放弃）
    if (!(await ensureWikiIndex())) return
    const retry = resolveWikiTarget(target, getActiveBaseDir())
    if (retry.kind === 'ok') await followWikilink(target, heading, retry)
    return
  }
  if (res.kind === 'missing') {
    showToast(t('wikilink.notFound', { target }))
    return
  }
  if (res.kind === 'ambiguous') {
    showToast(t('wikilink.ambiguous', { count: res.paths.length }))
    return
  }
  await openPath(res.path)
  if (heading) jumpToHeading(heading)
}

/** 启动装配：i18n、平台类、主题恢复、编辑器挂载、工具栏/标签栏/快捷键/菜单事件绑定 */
async function boot() {
  try {
    // 全局错误捕获最先安装：启动期任意阶段抛错都能经主进程落到本机日志
    installErrorReport()
    // 静态模板注入最先于一切 DOM 扫描：i18n 的 data-i18n 扫描与各 wire* 的
    // getElementById 都依赖完整 DOM（浮层/面板 HTML 在 src/templates/*.html）
    installStaticPartials()
    // 图标占位（data-icon）先于文案填充：icon-only 按钮不带 data-i18n，两者互不干扰，
    // 但图标必须在首帧前就位
    mountIcons()
    applyDomTexts()
    refreshMenuShortcuts()
    onShortcutsChanged(refreshMenuShortcuts)
    // Mac 隐藏标题栏：工具栏让出红绿灯按钮的空间
    if (navigator.userAgent.includes('Macintosh')) {
      document.documentElement.classList.add('mac')
    }
    // 菜单栏文案与语言码跟随当前语言（主进程据此重建菜单、切换文件树排序规则）
    native?.setLocaleInfo({ labels: menuLabels(), locale: getLocale() })
    const dark = getTheme() === 'dark'
    // 幂等再同步：<head> 内联脚本已在首帧前挂好 html.dark，这里兜底保持一致
    document.documentElement.classList.toggle('dark', dark)
    setMermaidTheme(dark ? 'dark' : 'default')
    // 主题预设与自定义 CSS：恢复持久化的变量覆盖层
    restoreThemeStyles()
    // 文件式主题：异步经 IPC 读取注入（赶在编辑器挂载前，避免先闪内置配色；
    // 主题文件已被删除时回落内置变量并提示）
    await restoreFileTheme((name) => showToast(t('settings.themeFileMissing', { name })))
    // 源码模式行号开关：恢复持久化状态（body class，CSS 层控制）
    applySourceLineNumbers()
    // 底部状态栏：应用显示开关，并订阅标签状态变化（编码 / 换行 / 保存状态）
    initStatusBar(activeTab, onTitleChanged)
    // 拼写检查开关：恢复持久化状态（#panes 容器 spellcheck 属性，可编辑根经继承获得）
    applySpellcheck()
    // 排版设置：恢复持久化配置（CSS 变量层，不触碰编辑器实例）
    applyTypography()
    // 专注/打字机模式：恢复专注 body class，挂打字机选区监听
    applyWritingModes()
    wireTypewriter()

    // 文档变更钩子：置脏同步每键必做；恢复副本 / 字数 / 大纲走低优合并回调；
    // onDocUpdate 仅保留结构变化的通知位（当前无同步消费者）
    setEditorHooks({
      // 置脏同步（O(1)，每键必做）：驱动标签圆点、窗口标题与关闭保护
      onDocDirty: () => markDirty(),
      // 低优合并回调（O(n)，至多约 4 次/秒）：恢复副本 + 字数统计 + 大纲刷新。
      // 恢复副本走原始序列化串：与 currentMarkdown 同做空单元格规范化，
      // 避免 <br /> 占位（及其连带的转义伪影）经恢复副本污染文档
      onMarkdownChange: (md) => {
        const clean = normalizeEmptyTableCells(md)
        updateWordCount(clean)
        // 先按内容比对同步脏标记，仅在确有未保存内容时写恢复副本——
        // 写盘成功清副本后，milkdown 200ms 防抖的 updated 回调仍会携带
        // 已落盘内容在迟到拍点到达，无脑写副本会让已保存的文档
        // 以恢复副本"复活"（下次启动多出与磁盘相同的 recovered 标签）
        syncDirtyWith(clean)
        if (activeTab()?.dirty) {
          saveDoc(clean)
        } else {
          // 不脏：当前内容已落盘（或已被清空）→ 恢复副本失去意义，清掉。
          // 只写不清会让「删空恢复副本内容」陷入死循环：删空后 dirty=false、
          // 副本不更新，退出不弹确认，下次启动又恢复旧内容（v0.2.0 实测）。
          // 与 files.ts 保存成功后 `if (!hasDirty()) clearDoc()` 同语义
          clearDoc()
        }
        refreshOutline()
        // 局部图谱面板打开时随编辑节拍刷新（未保存的新出链即时可见）
        notifyLocalGraphDocChanged()
      },
      // 此前大纲在这里每事务同步刷新：全文档遍历 + slugify + 全量 DOM 重建，
      // 是序列化防抖优化漏掉的同级 O(n) 消费者（且源码模式完全不更新）。
      // 改挂 onMarkdownChange 低优拍点后，本回调暂无消费者
      onDocUpdate: () => {},
    })

    const restored = loadDoc()
    const tab = newTab(nextUntitledName(), restored ?? DEMO_DOC)
    if (restored != null) {
      // 恢复副本：不可被"打开文件"原地替换，且**视为有未保存内容**——
      // 副本的存在本身就意味着上次有内容未落盘。dirty 缺省为 false 会让
      // 用户直接退出时不弹确认、副本永不清除，下次启动又是同一份内容
      // （死循环）；置脏后：放弃退出即清（confirm_discard_changes 同款语义）、
      // 保存即清、继续编辑则副本跟进
      tab.recovered = true
      tab.dirty = true
      renderTabs()
    }
    setActiveTabId(tab.id)
    await mountEditor(tab.markdown)
    updateWordCount(tab.markdown)
    updateTitle()
    renderTabs()
    // 首屏大纲（listener.updated 只在文档变化时触发）
    const outlineList = document.getElementById('outline-list')
    const view = getPmView()
    if (outlineList && view) renderOutline(outlineList, collectOutline(view.state.doc), view)

    // 工具栏
    document.getElementById('sidebar-toggle-btn')?.addEventListener('click', () => toggleSidebar())
    wireSidebarTabs()
    syncSidebarState()
    // 视图切换分段控件（编辑 / 分屏 / 源码）：三态互斥，点已按下的段不回退——
    // 回退点另一段即可；快捷键 ⌘E / ⌘⇧E 仍是开关语义
    document
      .getElementById('view-wysiwyg-btn')
      ?.addEventListener('click', () => setViewMode('wysiwyg'))
    document.getElementById('view-split-btn')?.addEventListener('click', () => setViewMode('split'))
    document
      .getElementById('source-mode-btn')
      ?.addEventListener('click', () => setViewMode('source'))

    // ⋯ 溢出菜单
    document.getElementById('menu-open-btn')?.addEventListener('click', () => {
      closeMoreMenu()
      void openDocument()
    })
    // 保存：顶栏不再放常驻按钮（已有 ⌘S、原生菜单与自动保存），菜单里保留可点击入口
    document.getElementById('menu-save-btn')?.addEventListener('click', () => {
      closeMoreMenu()
      void saveDocument()
    })
    // 局部图谱：侧边栏「关系」面板，当前笔记的邻域迷你力导向图
    document.getElementById('menu-localgraph-btn')?.addEventListener('click', () => {
      toggleSidebar('relations')
      closeMoreMenu()
    })
    document.getElementById('menu-find-btn')?.addEventListener('click', () => {
      openFindBar()
      closeMoreMenu()
    })
    // AI 问答：侧边栏面板（与大纲/文件/关系同一套互斥逻辑）
    document.getElementById('menu-ai-chat-btn')?.addEventListener('click', () => {
      toggleSidebar('ai')
      closeMoreMenu()
    })
    document.getElementById('menu-export-pdf-btn')?.addEventListener('click', () => {
      runExport((m) => m.exportPdf(activeTab()?.name))
      closeMoreMenu()
    })
    document.getElementById('menu-export-html-btn')?.addEventListener('click', () => {
      runExport((m) => m.exportHtml(currentMarkdown(), activeTab()?.name ?? t('tab.untitled')))
      closeMoreMenu()
    })
    // Word / 长图 / ePub：离屏渲染导出（仅桌面壳环境可用）
    document.getElementById('menu-export-word-btn')?.addEventListener('click', () => {
      runExport((m) =>
        m.exportWord(currentMarkdown(), activeTab()?.name ?? t('tab.untitled'), getActiveBaseDir()),
      )
      closeMoreMenu()
    })
    document.getElementById('menu-export-longimage-btn')?.addEventListener('click', () => {
      runExport((m) =>
        m.exportLongimage(
          currentMarkdown(),
          activeTab()?.name ?? t('tab.untitled'),
          getActiveBaseDir(),
        ),
      )
      closeMoreMenu()
    })
    document.getElementById('menu-export-epub-btn')?.addEventListener('click', () => {
      runExport((m) =>
        m.exportEpub(currentMarkdown(), activeTab()?.name ?? t('tab.untitled'), getActiveBaseDir()),
      )
      closeMoreMenu()
    })
    document.getElementById('menu-export-latex-btn')?.addEventListener('click', () => {
      runExport((m) =>
        m.exportLatex(
          currentMarkdown(),
          activeTab()?.name ?? t('tab.untitled'),
          getActiveBaseDir(),
        ),
      )
      closeMoreMenu()
    })
    // 浏览器环境没有离屏渲染能力，隐藏这三项（HTML / PDF 导出仍可用），⋯ 菜单与
    // 窗口内菜单栏的「导出」同条件；AI 问答依赖壳层网络与 Key 隔离，浏览器下连同
    // 侧边栏的 AI 标签一并隐藏
    if (!native) {
      for (const id of [
        'menu-export-word-btn',
        'menu-export-longimage-btn',
        'menu-export-epub-btn',
        'menu-ai-chat-btn',
        'menubar-export-word',
        'menubar-export-longimage',
        'menubar-export-epub',
      ]) {
        const btn = document.getElementById(id)
        if (btn) btn.hidden = true
      }
      const aiTab = document.querySelector<HTMLButtonElement>('[data-sidebar-tab="ai"]')
      if (aiTab) aiTab.hidden = true
    }
    document.getElementById('menu-insert-toc-btn')?.addEventListener('click', () => {
      const view = getPmView()
      if (view && !isSourceMode()) insertToc(view)
      closeMoreMenu()
    })
    // 反向链接：列出全工作区引用当前笔记的 [[..]]
    document.getElementById('menu-backlinks-btn')?.addEventListener('click', () => {
      closeMoreMenu()
      void openBacklinks()
    })
    // 关系图谱：力导向布局呈现全工作区双链关系
    document.getElementById('menu-graph-btn')?.addEventListener('click', () => {
      closeMoreMenu()
      void openGraph()
    })
    // 分屏：低频的视图切换，放悬浮菜单而非工具栏（工具栏只留高频按钮）
    document.getElementById('menu-split-view-btn')?.addEventListener('click', () => {
      toggleSplitView()
      closeMoreMenu()
    })
    document.getElementById('more-btn')?.addEventListener('click', (e) => {
      e.stopPropagation()
      const menu = document.getElementById('more-menu')
      if (!menu) return
      if (menu.hidden) positionMoreMenu(menu, e.currentTarget as HTMLElement)
      menu.hidden = !menu.hidden
    })
    // 点击菜单外任意位置收起
    document.addEventListener('click', (e) => {
      const menu = document.getElementById('more-menu')
      if (!menu || menu.hidden) return
      const target = e.target as HTMLElement
      if (!target.closest('#more-menu') && !target.closest('#more-btn')) {
        menu.hidden = true
      }
    })

    document.getElementById('open-folder-btn')?.addEventListener('click', () => void openFolder())
    // 清空最近文件：二次确认后清空本地列表与系统最近文档
    document.getElementById('clear-recent-btn')?.addEventListener('click', () => {
      if (window.confirm(t('files.clearRecentConfirm'))) clearRecentDocuments()
    })
    // 清空已打开文件夹：二次确认后仅移除侧边栏引用（不删除磁盘文件）
    document.getElementById('clear-folder-btn')?.addEventListener('click', () => {
      if (window.confirm(t('files.clearFoldersConfirm'))) clearFolderEntries()
    })
    // 双击标签栏空白区新建标签（单击保留给未来的其他交互）
    document.getElementById('tab-bar')?.addEventListener('dblclick', (e) => {
      if (e.target === e.currentTarget) createNewTab()
    })

    document.getElementById('theme-toggle')?.addEventListener('click', () => {
      void applyTheme(!document.documentElement.classList.contains('dark'))
    })

    // 自绘标题栏窗口控制（html.win 时显示；双击工具栏拖拽区由系统处理）
    document.getElementById('win-min')?.addEventListener('click', () => native?.winMinimize())
    const winMaxBtn = document.getElementById('win-max')
    winMaxBtn?.addEventListener('click', () => native?.winMaximizeToggle())
    document.getElementById('win-close')?.addEventListener('click', () => native?.winClose())
    native?.onWindowMaximize((isMax) => winMaxBtn?.classList.toggle('maximized', isMax))

    // 文件名居中：两簇尺寸随窗口 / 语言变化，观察它们在变化时重算标题的补正内边距
    const titleObserver = new ResizeObserver(() => centerWindowTitle())
    for (const sel of ['.toolbar-left', '.toolbar-end']) {
      const cluster = document.querySelector(sel)
      if (cluster) titleObserver.observe(cluster)
    }
    centerWindowTitle()

    // 设置面板
    document.getElementById('menu-settings-btn')?.addEventListener('click', () => {
      closeMoreMenu()
      openSettings()
    })
    wireSettings()

    // 粘贴图片上下文：策略来自设置，目录来自当前标签页路径
    setImagePasteContext({
      getStrategy: () => getCurrentImageStrategy(),
      getBaseDir: () => getActiveBaseDir(),
    })

    // 链接跳转上下文：相对路径按当前标签页所在目录解析；悬停 Mod 键显示 pointer
    setLinkNavContext({ getBaseDir: () => getActiveBaseDir() })
    wireLinkNav()

    // 双链上下文：解析基于索引缓存（未就绪返回 pending），点击跟随打开目标文档；
    // 索引在 boot 预热一次，之后由保存/改名/新建/文件夹变更的失效钩子调度重扫
    setWikilinkRootsProvider(() =>
      [...folderList().map((f) => f.path), getActiveBaseDir()].filter((r): r is string => !!r),
    )
    setWikilinkContext({
      resolve: (target) => {
        const res = resolveWikiTarget(target, getActiveBaseDir())
        // pending（缓存未就绪/根目录刚可用）时重新调度扫描：boot 时可能无
        // 打开文件夹空跑一次，文件打开后由这里补扫，装饰随刷新落地
        if (res.kind === 'pending') void ensureWikiIndex()
        return res
      },
      follow: (target, heading, res) => void followWikilink(target, heading, res),
    })
    void ensureWikiIndex()

    /**
     * 焦点是否在「非编辑器的」文本输入控件内。
     * 编辑器本体（ProseMirror / CodeMirror 的 contenteditable）不算——全局
     * 快捷键在编辑区内须照常生效，只有真正会打断输入的输入框才需要让行。
     */
    const isTextFieldTarget = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      !target.closest('#editor, #src-editor') &&
      (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName))

    // 快捷键（源码模式下 F 键交给 CodeMirror）
    // 快捷键配置从 localStorage 读取，与主进程菜单 accelerator 保持一致
    window.addEventListener('keydown', (e) => {
      // IME 组字期间（中文输入法用 Enter/空格确认候选词）与长按重复不响应全局快捷键
      if (e.isComposing || e.repeat) return
      if (e.key === 'Escape') {
        closeMoreMenu()
        closeSettings()
        closeLinkBar()
        closeContextMenu()
        closeTabMenu()
        closeFolderMenu()
        closeQuickSwitch()
        closeCommandPalette()
        closeSearch()
        closeBacklinks()
        closeGraph()
        // Esc 只收起「局部图谱」标签（与快捷键开关同义）。此前这里无条件调
        // closeLocalGraph，而它会连带隐藏整个侧边栏——大纲 / 文件开着时按 Esc
        // 也会被收起（局部图谱面板加入前 Esc 并不关侧边栏，属附带回归）
        if (activeSidebarTab() === 'relations') closeSidebar()
        // AI 气泡：Esc 收起并中止在途请求（内部已处理按键，这里兜底统一入口）
        closeAiBubble()
        // 焦点在编辑器里时也能用 Esc 收起查找栏（关闭后焦点归还编辑器）
        closeFindBar()
      }
      const mod = e.metaKey || e.ctrlKey
      if (!mod) return
      const shortcuts = loadShortcuts()
      const acc = eventToAccelerator(e)
      // 焦点在输入框内时只放行保存类快捷键，其余交给输入框：
      // 否则在链接栏 / 查找栏 / 搜索框 / 设置面板输入时按 Cmd+T 等会打断输入
      if (
        isTextFieldTarget(e.target) &&
        !isSameAccelerator(acc, shortcuts['save']) &&
        !isSameAccelerator(acc, shortcuts['save-as'])
      ) {
        return
      }
      if (isSameAccelerator(acc, 'CmdOrCtrl+,')) {
        // 设置面板：平台惯例键位（macOS Cmd+, / Windows Ctrl+,）。
        // 浏览器模式无菜单栏，这里是唯一入口；桌面壳下菜单 accelerator
        // 先消费按键，此分支不会重复触发
        e.preventDefault()
        openSettings()
      } else if (isSameAccelerator(acc, shortcuts['quick-switch'])) {
        e.preventDefault()
        openQuickSwitch()
      } else if (isSameAccelerator(acc, shortcuts['command-palette'])) {
        e.preventDefault()
        openCommandPalette()
      } else if (isSameAccelerator(acc, shortcuts['search-files'])) {
        e.preventDefault()
        openSearch()
      } else if (isSameAccelerator(acc, shortcuts['backlinks'])) {
        e.preventDefault()
        toggleBacklinks()
      } else if (isSameAccelerator(acc, shortcuts['graph'])) {
        e.preventDefault()
        toggleGraph()
      } else if (isSameAccelerator(acc, shortcuts['local-graph'])) {
        e.preventDefault()
        // 侧边栏面板本身即开关式（再点一次收起）
        toggleSidebar('relations')
      } else if (isSameAccelerator(acc, shortcuts['ai-assist'])) {
        e.preventDefault()
        // 有选区时浮出气泡供选择动作；无选区由气泡内提示引导
        openAiBubble()
      } else if (isSameAccelerator(acc, shortcuts['find']) && !isSourceMode()) {
        e.preventDefault()
        openFindBar()
      } else if (isSameAccelerator(acc, shortcuts['source-mode'])) {
        e.preventDefault()
        setSourceMode(!isSourceMode())
      } else if (isSameAccelerator(acc, shortcuts['split-view'])) {
        e.preventDefault()
        toggleSplitView()
      } else if (isSameAccelerator(acc, shortcuts['new-tab'])) {
        e.preventDefault()
        createNewTab()
      } else if (isSameAccelerator(acc, shortcuts['close-tab'])) {
        e.preventDefault()
        const id = getActiveTabId()
        if (id) void closeTab(id)
      } else {
        // 通用兜底：无原生菜单的壳（Windows Tauri / 浏览器）按 accelerator
        // 反查快捷键配置，走与菜单事件同一条分发路（打开/保存/导出/格式化）。
        // 有原生菜单的桌面壳菜单 accelerator 先消费按键，
        // keydown 不会到达这里，不存在重复触发
        const hit = Object.entries(shortcuts).find(
          ([action, accelerator]) =>
            isSameAccelerator(acc, accelerator) &&
            (action.startsWith('fmt-') || action in menuHandlers),
        )
        if (hit) {
          e.preventDefault()
          dispatchMenuAction(hit[0])
        }
      }
    })

    // 更新重启前的保存握手（「保存并重启」）：走与菜单保存同一条
    // saveDocument 串行队列（写盘成功清脏 / 失败保留脏标记 / 另存为取消不动），
    // 结束后回报结果——以「是否仍有未保存标签」为准，任何标签未保存成功
    // 都回报 false，主进程据此不重启（暂存的更新由 autoInstallOnAppQuit 兜底）
    native?.onSaveRequest(() => {
      void saveDocument().then(() => native?.reportSaveResult(!hasDirty()))
    })

    // 菜单（配置经 native 同步到壳层重建）
    // 动作处理表提升到 boot 作用域：菜单分发与命令面板共用同一批函数
    //（命令即菜单，不另建第二套语义——面板只是同一动作的另一个入口）
    const menuHandlers: Record<string, () => void> = {
      open: () => void openDocument(),
      'open-folder': () => void openFolder(),
      save: () => void saveDocument(),
      'save-as': () => void saveDocument(true),
      history: () => void openHistory(),
      backlinks: () => void openBacklinks(),
      graph: () => void openGraph(),
      'local-graph': () => toggleSidebar('relations'),
      'open-settings': () => openSettings(),
      'new-tab': () => createNewTab(),
      'close-tab': () => {
        const id = getActiveTabId()
        if (id) void closeTab(id)
      },
      'export-html': () =>
        runExport((m) => m.exportHtml(currentMarkdown(), activeTab()?.name ?? t('tab.untitled'))),
      'export-pdf': () => runExport((m) => m.exportPdf(activeTab()?.name)),
      'export-word': () =>
        runExport((m) =>
          m.exportWord(
            currentMarkdown(),
            activeTab()?.name ?? t('tab.untitled'),
            getActiveBaseDir(),
          ),
        ),
      'export-longimage': () =>
        runExport((m) =>
          m.exportLongimage(
            currentMarkdown(),
            activeTab()?.name ?? t('tab.untitled'),
            getActiveBaseDir(),
          ),
        ),
      'export-epub': () =>
        runExport((m) =>
          m.exportEpub(
            currentMarkdown(),
            activeTab()?.name ?? t('tab.untitled'),
            getActiveBaseDir(),
          ),
        ),
      'export-latex': () =>
        runExport((m) =>
          m.exportLatex(
            currentMarkdown(),
            activeTab()?.name ?? t('tab.untitled'),
            getActiveBaseDir(),
          ),
        ),
      'clear-recent': () => clearRecentDocuments(),
    }
    // 菜单动作分发：原生菜单事件（桌面壳）与渲染层 keydown 兜底
    // （Windows Tauri / 浏览器，无原生菜单）共用同一条路
    const dispatchMenuAction = (action: string): void => {
      // 格式化命令：统一走 format 命令层；仅在所见即所得为可编辑侧时生效——
      // 纯源码模式下它是隐藏的，分屏中源码为编辑侧时它是只读跟随
      // （改了也不会显示，还会被下一次源码→所见即所得同步覆盖）
      if (action.startsWith('fmt-')) {
        const view = getPmView()
        if (view && canEditWysiwyg()) applyFormatAction(view, action)
        return
      }
      menuHandlers[action]?.()
    }
    native?.onMenu(dispatchMenuAction)

    // 窗口内菜单栏（Windows / Linux）：条目动作与原生菜单事件走同一条分发路。
    // 自动保存 / 重新载入 / 全屏在 macOS 是壳内（原生菜单）处理的，这里对应到渲染层实现；
    // 撤销 / 重做 / 全选与剪贴板命令面向当前可编辑侧
    wireMenubar({
      run: (action) => {
        if (action === 'autosave') return setAutosaveOn(!isAutosaveOn())
        if (action === 'view-reload') return location.reload()
        if (action === 'view-fullscreen') return toggleFullscreen()
        if (action.startsWith('recent::')) return void openPath(action.slice('recent::'.length))
        if (action.startsWith('edit-')) {
          const edit = action.slice('edit-'.length)
          if (edit === 'undo' || edit === 'redo' || edit === 'select-all')
            return void editCommand(edit)
          return runClipboardCommand(edit as 'cut' | 'copy' | 'paste', !canEditWysiwyg())
        }
        dispatchMenuAction(action)
      },
      recents: recentList,
      isAutosaveOn,
      canFormat: () => canEditWysiwyg() && !!getPmView(),
    })

    // 命令面板命令源：标题/关键词表集中在此（i18n 键全部复用既有 menu.*/settings.* 组）
    const COMMAND_DEFS: Record<string, [string, string]> = {
      open: ['menu.open', 'open file'],
      'open-folder': ['menu.openFolder', 'open folder workspace'],
      save: ['menu.save', 'save write disk'],
      'save-as': ['menu.saveAs', 'save as copy'],
      history: ['menu.history', 'history snapshot version'],
      backlinks: ['menu.backlinks', 'backlinks who links here'],
      graph: ['menu.graph', 'graph view links map'],
      'local-graph': ['menu.localGraph', 'local graph neighbors current note'],
      'open-settings': ['menu.settings', 'settings preferences options'],
      'new-tab': ['menu.newTab', 'new tab document'],
      'close-tab': ['menu.closeTab', 'close tab'],
      'export-html': ['menu.exportHtml', 'export html web'],
      'export-pdf': ['menu.exportPdf', 'export pdf print'],
      'export-word': ['menu.exportWord', 'export word docx'],
      'export-longimage': ['menu.exportLongimage', 'export long image png'],
      'export-epub': ['menu.exportEpub', 'export epub ebook'],
      'export-latex': ['menu.exportLatex', 'export latex tex'],
      'insert-toc': ['menu.insertToc', 'toc table of contents outline'],
      'view-source': ['settings.shortcutSourceMode', 'source mode codemirror text'],
      'view-split': ['settings.shortcutSplitView', 'split view preview side'],
      'toggle-autosave': ['menu.autosave', 'autosave toggle switch'],
      'fmt-bold': ['menu.bold', 'bold strong'],
      'fmt-italic': ['menu.italic', 'italic emphasize'],
      'fmt-mark': ['menu.highlight', 'highlight mark'],
      'fmt-sup': ['menu.superscript', 'superscript'],
      'fmt-sub': ['menu.subscript', 'subscript'],
      'fmt-link': ['menu.link', 'link url href'],
      'fmt-h1': ['menu.h1', 'heading 1 title'],
      'fmt-h2': ['menu.h2', 'heading 2'],
      'fmt-h3': ['menu.h3', 'heading 3'],
      'fmt-h4': ['menu.h4', 'heading 4'],
      'fmt-h5': ['menu.h5', 'heading 5'],
      'fmt-h6': ['menu.h6', 'heading 6'],
      'fmt-paragraph': ['menu.paragraph', 'paragraph plain body'],
      'fmt-quote': ['menu.quote', 'quote blockquote'],
      'fmt-codeblock': ['menu.codeBlock', 'code block fence'],
      'fmt-bullet': ['menu.bulletList', 'bullet unordered list'],
      'fmt-ordered': ['menu.orderedList', 'ordered numbered list'],
    }
    registerCommands(() => {
      const items: CommandItem[] = []
      // 菜单动作（clear-recent 为破坏性操作且无确认，不入面板）
      for (const [id, run] of Object.entries(menuHandlers)) {
        const def = COMMAND_DEFS[id]
        if (def) items.push({ id, title: t(def[0]), keywords: def[1], run })
      }
      // 视图 / 外观切换
      items.push(
        {
          id: 'view-source',
          title: t('settings.shortcutSourceMode'),
          keywords: COMMAND_DEFS['view-source'][1],
          run: () => setSourceMode(!isSourceMode()),
        },
        {
          id: 'view-split',
          title: t('settings.shortcutSplitView'),
          keywords: COMMAND_DEFS['view-split'][1],
          run: () => toggleSplitView(),
        },
        {
          id: 'toggle-autosave',
          title: t('menu.autosave'),
          keywords: COMMAND_DEFS['toggle-autosave'][1],
          run: () => setAutosaveOn(!isAutosaveOn()),
        },
      )
      // 格式化命令：与菜单 fmt-* 分发同一守卫（仅所见即所得可编辑侧生效）
      for (const id of Object.keys(COMMAND_DEFS).filter((k) => k.startsWith('fmt-'))) {
        const [titleKey, kw] = COMMAND_DEFS[id]
        items.push({
          id,
          title: t(titleKey),
          keywords: kw,
          run: () => {
            const view = getPmView()
            if (view && canEditWysiwyg()) applyFormatAction(view, id)
          },
        })
      }
      // AI 选区动作：仅在启用后出现（未启用时这些命令会直接提示去设置里开启）
      if (isAiEnabled()) {
        for (const action of AI_ACTIONS) {
          items.push({
            id: `ai-${action.id}`,
            title: `${t('ai.title')}: ${t(action.labelKey)}`,
            keywords: `ai assistant ${action.id} rewrite polish translate proofread`,
            run: () => startAiAction(action.id),
          })
        }
        items.push({
          id: 'ai-chat',
          title: `${t('ai.title')}: ${t('ai.chat.title')}`,
          keywords: 'ai chat assistant ask workspace rag qa 问答 提问 检索',
          run: () => toggleSidebar('ai'),
        })
      }
      return items
    })
    // 自动保存：渲染层为状态权威，启动对齐菜单并按需起定时器；菜单勾选走单入口
    initAutosave()
    native?.onAutosave((enabled) => setAutosaveOn(enabled))
    // 外部修改检测：同步打开文件集合给主进程监视器 + 订阅变化事件
    // （干净标签自动重载、脏标签弹条二选一；浏览器环境两者皆空操作）
    initFileWatcherBridge()
    initActiveFileHighlight()
    initDirWatcherBridge()
    wireFileChanged()
    // 文件关联：Finder 双击 / 系统打开方式
    native?.onOpenPath((path) => void openPath(path))
    // 「打开最近文件」菜单：主进程菜单项点击 → 按路径打开
    native?.onRecentOpen((path) => void openPath(path))

    // 拖拽打开：拖 .md 进窗口新标签打开，拖图片按粘贴策略插入
    wireDragDrop()

    wireFindBar()
    wireLinkBar()
    wireContextMenu()
    // 标签栏右键菜单：关闭当前/其他/左侧/右侧/已保存/全部
    wireTabMenu()
    wireQuickSwitch()
    wireCommandPalette()
    wireFontZoom()
    wireSearch()
    // 反向链接面板：数据来自双链索引，索引刷新时自动重渲染
    wireBacklinks()
    // 关系图谱：canvas + d3-force 力导向布局（面板打开时才加载数据）
    wireGraph()
    // 局部图谱侧边栏面板：当前笔记邻域迷你力导向图
    wireLocalGraph()
    // 分屏交互：分隔条拖拽 / 点选可编辑侧 / 两侧滚动近似同步
    wireSplit()
    // 侧边栏分隔条：拖拽调宽 / 双击复位
    wireSidebarResize()
    // 历史版本面板：恢复只把快照载入编辑器并置脏，是否覆盖磁盘由用户后续保存决定
    wireHistory({
      onRestore: async (content) => {
        const tab = activeTab()
        if (!tab) return
        tab.markdown = content
        await replaceEditor(content)
        // 与文档变更钩子保持同一套副作用：恢复副本 / 字数 / 脏标记
        const clean = normalizeEmptyTableCells(content)
        saveDoc(clean)
        updateWordCount(clean)
        markDirty()
        renderTabs()
        updateTitle()
      },
    })
    // 表格工具栏按钮：源码模式下无 PM 视图，忽略
    wireTableToolbar(() => (isSourceMode() ? null : getPmView()))
    // AI 选区气泡：装配按钮与事件，并按配置决定是否可用
    initAiBubble()
    // AI 问答面板：装配输入与流式渲染，文档内容由本处注入（避免模块级依赖 tabs）
    wireAiChat({
      getDocument: () => ({
        name: activeTab()?.name ?? t('tab.untitled'),
        content: currentMarkdown(),
      }),
    })
    renderFilesSidebar()
    // 最近文件列表全量同步给主进程，构建原生菜单「打开最近文件」子菜单
    native?.recentSync(recentList())
    // 快捷键配置同步给主进程，更新菜单 accelerator
    native?.syncShortcuts(loadShortcuts())
    // 就绪信号：主进程补发排队中的待打开文件
    native?.ready()
    // 干净退出（无未保存内容）时清除恢复副本并停掉自动保存定时器；
    // 退出前先把挂起中的低优序列化落盘，保证恢复副本覆盖到最后一次输入
    window.addEventListener('beforeunload', () => {
      flushMarkdownSync()
      stopAutosave()
      if (!hasDirty()) clearDoc()
    })
  } catch (err) {
    // 启动失败时把错误显示出来，方便开发期排查
    const tip = document.createElement('pre')
    tip.style.cssText = 'color:#d1242f;padding:16px;white-space:pre-wrap'
    tip.textContent = t('boot.failed') + (err instanceof Error ? err.stack : String(err))
    document.body.appendChild(tip)
    throw err
  }
}

void boot()
