/**
 * 窗口内菜单栏（Windows / Linux）。
 *
 * 这两个平台没有系统菜单栏，此前只有一个 ⋯ 菜单：macOS 原生菜单里的另存为、历史版本、
 * 新建 / 关闭标签页、自动保存开关、全部格式化命令等都没有可点击的入口。现在顶栏左侧
 * 常驻「文件 / 编辑 / 视图 / 导出 / 格式」五个菜单，结构与条目对齐 macOS 原生菜单
 * （src-tauri/src/menu.rs），动作走同一条分发路（命令即菜单：⋯ 菜单 / 命令面板 /
 * 本菜单栏共用处理表，由 main.ts 经 MenubarContext.run 注入）。
 * Mac 有系统菜单栏，菜单栏整体不显示（05-platform.css）。
 *
 * 交互与系统菜单栏一致：点击展开，展开期间悬停到别的顶层菜单直接切换；再点一次、
 * 点击菜单外、焦点离开或窗口失焦时收起，选中条目后收起；Esc 收起并把焦点交还菜单
 * 打开前的位置，← → 在顶层菜单间移动，↑ ↓ 在条目间移动，「打开最近文件」的子菜单
 * → 进入、← 返回。
 *
 * 下拉面板挂在 .toolbar 之外的 #menubar-popups：工具栏整行是窗口拖拽区（壳层
 * tmd-api-shim.js 的 dragHit），面板若落在拖拽区内，按在分隔线 / 留白上会被当成拖窗口。
 *
 * 面板与条目是静态模板（src/templates/menubar.html，data-i18n 随语言切换自动更新），
 * 本模块只管开关、定位、焦点与两处动态状态（勾选项、最近文件子菜单）。
 *
 * @author chiangyang
 */
import { t } from './i18n'

/** 「打开最近文件」子菜单的一条记录 */
export interface MenubarEntry {
  path: string
  name: string
}

/** main.ts 注入的动作与状态源：本模块不直接依赖编辑器 / 文件模块 */
export interface MenubarContext {
  /** 执行条目动作：data-menu-action 原样传入（recent:: 前缀为最近文件） */
  run(action: string): void
  /** 「打开最近文件」的数据源（最新在前） */
  recents(): MenubarEntry[]
  isAutosaveOn(): boolean
  /** 格式命令只作用于所见即所得侧；为 false 时「格式」菜单整组置灰 */
  canFormat(): boolean
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

/** 下拉面板的左缘：对齐到顶层按钮左缘，不越过视口右缘（留 8px 边距） */
export function clampPopupLeft(
  buttonLeft: number,
  popupWidth: number,
  viewportWidth: number,
): number {
  return Math.max(8, Math.min(buttonLeft, viewportWidth - popupWidth - 8))
}

/** 环形取下一个下标（顶层菜单间 ← → 移动） */
export function cycleIndex(current: number, delta: number, length: number): number {
  if (length <= 0) return 0
  return (current + delta + length) % length
}

// ---------------------------------------------------------------------------
// 状态与 DOM
// ---------------------------------------------------------------------------

/** 菜单栏与面板的所在范围：点击 / 焦点落在其外即收起 */
const INSIDE = '#menubar, #menubar-popups'
/** 可编辑根元素：菜单打开前焦点在其上时记下，Esc 离开菜单栏后交还 */
const EDITOR_ROOT = '#editor .ProseMirror, #src-editor .cm-content'

/** 当前展开的菜单 id（null = 全部收起） */
let openId: string | null = null
let context: MenubarContext | null = null
/** 菜单打开前聚焦的可编辑根元素：Esc 离开菜单栏后把焦点交还给它 */
let lastFocus: HTMLElement | null = null
/** 按下顶层按钮的那一刻（焦点尚未转移）的活动元素：鼠标打开菜单时据此记下原焦点 */
let pressedFocus: HTMLElement | null = null
/** 最近一次获得焦点的元素（focusin 追踪）：键盘打开菜单时据此推断菜单打开前的焦点 */
let prevFocus: HTMLElement | null = null

/** 事件目标向上找匹配选择器的元素（目标不是 Element 时返回 null） */
function closestTo(target: EventTarget | null, selector: string): HTMLElement | null {
  return target instanceof Element ? (target.closest(selector) as HTMLElement | null) : null
}

function editorRoot(el: HTMLElement | null): HTMLElement | null {
  return el?.isConnected && el.matches(EDITOR_ROOT) ? el : null
}

function rootButtons(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('#menubar .menubar-root')]
}

function rootOf(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`#menubar .menubar-root[data-menu="${id}"]`)
}

/** 收起当前菜单（无菜单展开时无操作） */
export function closeMenubar(): void {
  if (!openId) return
  const id = openId
  openId = null
  document.getElementById(id)?.setAttribute('hidden', '')
  rootOf(id)?.setAttribute('aria-expanded', 'false')
}

/** 展开某个顶层菜单（已有菜单展开时直接切换过去） */
function show(btn: HTMLElement): void {
  const id = btn.dataset.menu
  const popup = id ? document.getElementById(id) : null
  if (!id || !popup || openId === id) return
  if (!openId) {
    // 鼠标打开看按下那一刻的焦点（click 到达时焦点已在按钮上），键盘打开退而看上一个焦点
    lastFocus = editorRoot(pressedFocus) ?? editorRoot(prevFocus)
  }
  if (openId) closeMenubar()
  openId = id
  reflectState(popup)
  popup.hidden = false
  popup.style.left = `${clampPopupLeft(
    btn.getBoundingClientRect().left,
    popup.offsetWidth,
    window.innerWidth,
  )}px`
  btn.setAttribute('aria-expanded', 'true')
}

/** 菜单展开前同步其中的动态状态：勾选项与「打开最近文件」子菜单 */
function reflectState(popup: HTMLElement): void {
  if (!context) return
  if (popup.id === 'menubar-file') {
    setChecked('menubar-autosave', context.isAutosaveOn())
    renderRecents(popup, context.recents())
  } else if (popup.id === 'menubar-view') {
    const on = document.fullscreenElement != null
    setChecked('menubar-fullscreen', on)
    const label = document.getElementById('menubar-fullscreen-label')
    if (label) label.textContent = t(on ? 'menu.exitFullscreen' : 'menu.viewFullscreen')
  } else if (popup.id === 'menubar-format') {
    popup.classList.toggle('is-muted', !context.canFormat())
  }
}

function setChecked(id: string, checked: boolean): void {
  document.getElementById(id)?.setAttribute('aria-checked', String(checked))
}

/** 重建「打开最近文件」的条目：空列表只留禁用占位项（与 macOS 子菜单同口径） */
function renderRecents(popup: HTMLElement, entries: MenubarEntry[]): void {
  const empty = document.getElementById('menubar-recent-empty')
  const sep = document.getElementById('menubar-recent-sep')
  const clearBtn = document.getElementById('menubar-clear-recent')
  if (!empty || !sep || !clearBtn) return
  popup.querySelectorAll('[data-recent-entry]').forEach((el) => el.remove())
  for (const entry of entries) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'menu-item'
    btn.setAttribute('role', 'menuitem')
    btn.dataset.menuAction = `recent::${entry.path}`
    btn.dataset.recentEntry = ''
    btn.textContent = entry.name
    sep.before(btn)
  }
  const none = entries.length === 0
  empty.hidden = !none
  sep.hidden = none
  clearBtn.hidden = none
}

/**
 * 当前菜单里可聚焦的条目（文档序）。子菜单的条目只在焦点已位于子菜单内时参与——
 * 否则 ↑ ↓ 会在主菜单条目与子菜单条目之间来回跳
 */
function focusableItems(popup: HTMLElement, inSub: boolean): HTMLElement[] {
  return [...popup.querySelectorAll<HTMLElement>('.menu-item')].filter(
    (el) =>
      !el.hidden &&
      !el.classList.contains('disabled') &&
      el.matches('button, [tabindex]') &&
      (el.closest('.menubar-sub') != null) === inSub,
  )
}

function onKeydown(e: KeyboardEvent): void {
  const target = e.target instanceof HTMLElement ? e.target : null
  if (!target) return
  const onRoot = target.closest('#menubar') != null
  const sub = target.closest<HTMLElement>('.menubar-sub')
  const roots = rootButtons()

  if (e.key === 'Escape') {
    if (openId) {
      // 第一次 Esc：收起面板，焦点回到顶层按钮（可继续 ← → 切换）
      const id = openId
      closeMenubar()
      rootOf(id)?.focus()
    } else if (onRoot) {
      // 第二次 Esc：离开菜单栏，焦点交还菜单打开前的位置
      target.blur()
      if (lastFocus?.isConnected) lastFocus.focus()
    } else {
      return
    }
    e.preventDefault()
    e.stopPropagation()
    return
  }

  const horizontal = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
  const vertical = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
  if (!horizontal && !vertical) return

  if (!openId) {
    // 面板未展开：顶层按钮上 ↑ ↓ 展开当前菜单并把焦点移到首 / 末条目
    const btn = target.closest<HTMLElement>('.menubar-root')
    if (!btn || !vertical) return
    show(btn)
    const items = focusableItems(document.getElementById(btn.dataset.menu ?? '') ?? btn, false)
    items[vertical > 0 ? 0 : items.length - 1]?.focus()
  } else if (sub) {
    // 子菜单内：← 返回「打开最近文件」本条；↑ ↓ 在子菜单条目间移动
    if (horizontal < 0) {
      sub.closest<HTMLElement>('.has-sub')?.focus()
    } else if (vertical) {
      const items = focusableItems(document.getElementById(openId) ?? sub, true)
      const at = items.findIndex((el) => el.contains(target))
      items[at < 0 ? 0 : cycleIndex(at, vertical, items.length)]?.focus()
    } else {
      return
    }
  } else if (horizontal > 0 && target.closest('.has-sub')) {
    // 「打开最近文件」上按 → ：进入子菜单（聚焦即展开，样式见 03-menus.css）
    focusableItems(document.getElementById(openId) ?? target, true)[0]?.focus()
  } else if (horizontal) {
    const next =
      roots[cycleIndex(roots.indexOf(rootOf(openId) ?? target), horizontal, roots.length)]
    show(next)
    next.focus()
  } else {
    // 面板内 ↑ ↓：在主菜单条目间移动，到头循环
    const items = focusableItems(document.getElementById(openId) ?? target, false)
    const at = items.findIndex((el) => el.contains(target))
    items[
      at < 0 ? (vertical > 0 ? 0 : items.length - 1) : cycleIndex(at, vertical, items.length)
    ]?.focus()
  }
  e.preventDefault()
  e.stopPropagation()
}

/**
 * 装配窗口内菜单栏（boot 调用一次）：顶层按钮的点击 / 悬停、条目执行、
 * 点击外部与焦点离开时收起、键盘导航
 */
export function wireMenubar(ctx: MenubarContext): void {
  const nav = document.getElementById('menubar')
  const popups = document.getElementById('menubar-popups')
  if (!nav || !popups) return
  context = ctx

  nav.addEventListener('click', (e) => {
    const btn = closestTo(e.target, '.menubar-root')
    if (!btn) return
    if (openId === btn.dataset.menu) closeMenubar()
    else show(btn)
  })
  // 按下顶层按钮的那一刻记下活动元素：随后的 mousedown 默认行为会把焦点移到按钮上，
  // click 到达时已无从得知菜单打开前焦点在哪
  nav.addEventListener(
    'pointerdown',
    () => {
      pressedFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    },
    true,
  )
  // 已有菜单展开时，悬停到别的顶层按钮直接切换（系统菜单栏同款）
  nav.addEventListener('pointerover', (e) => {
    if (!openId) return
    const btn = closestTo(e.target, '.menubar-root')
    if (btn && btn.dataset.menu !== openId) show(btn)
  })
  popups.addEventListener('click', (e) => {
    const item = closestTo(e.target, '[data-menu-action]')
    if (!item?.dataset.menuAction) return
    const action = item.dataset.menuAction
    closeMenubar()
    ctx.run(action)
  })
  // 点击菜单栏与面板之外 / 焦点离开：收起。点击事件照常冒泡，⋯ 菜单等各自的
  // 「点外部收起」监听不受影响
  const outside = (target: EventTarget | null) => closestTo(target, INSIDE) == null
  document.addEventListener('click', (e) => {
    if (openId && outside(e.target)) closeMenubar()
  })
  // 焦点追踪只记菜单栏之外的目标：键盘打开菜单时 prevFocus 才是「进入菜单栏之前」的焦点，
  // 而不是菜单栏自己的按钮
  document.addEventListener('focusin', (e) => {
    if (e.target instanceof HTMLElement && outside(e.target)) prevFocus = e.target
    if (openId && outside(e.target)) closeMenubar()
  })
  // 窗口失焦：系统菜单栏此时会收起，自绘的也照做，避免切回窗口时面板还开着
  window.addEventListener('blur', () => closeMenubar())
  nav.addEventListener('keydown', onKeydown)
  popups.addEventListener('keydown', onKeydown)
}

/**
 * 全屏切换（「视图 → 全屏」）：HTML 全屏 API。Tauri 运行时在 WebView2 检测到元素全屏时
 * 会把窗口切为无边框全屏、退出时还原（tauri-runtime-wry 的 ContainsFullScreenElementChanged
 * → SetFullscreen），无需新增壳层通道；自绘顶栏随网页铺满屏幕，菜单仍可用于退出。
 */
export function toggleFullscreen(): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {})
  } else {
    void document.documentElement.requestFullscreen().catch(() => {})
  }
}
