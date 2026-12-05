/**
 * 底部状态栏：字数（含选区）/ 阅读时间 | 光标位置 · 文件编码与换行 · 保存状态。
 *
 * 数据来源分两类：
 * - 推送：editor-core 在字数变化时调 updateReadingTime、在选区或视图模式变化时调
 *   setCursorPosition；files.ts 在保存流程的各结点调 noteSaveStart / noteSaveEnd
 * - 拉取：编码、换行与脏状态取自当前标签——tabs.updateTitle 每次都触发
 *   「标题变化」订阅（切标签 / 置脏 / 清脏 / 保存成功 / 语言切换都经它），回调里整体重绘
 *
 * 本模块被 editor-core 依赖，故不反向依赖 tabs（避免循环依赖）：标签访问器与
 * 订阅入口由 main.ts 经 initStatusBar 注入，DocTab 只做类型引入。
 * 显示开关持久化在 store（默认显示），关闭时挂 html.no-status-bar（boot.js 首帧前先挂一次防闪）。
 * 文案与段序号均为纯函数（单测覆盖），DOM 写入集中在一处。
 *
 * @author chiangyang
 */
import { t } from './i18n'
import type { LineEnding, TextEncoding } from './native'
import type { DocTab } from './tabs'
import { getStatusBarVisible } from './store'

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

/** 阅读速度估算口径：中日韩文字按字、其余按词 */
const CJK_CHARS_PER_MINUTE = 400
const WORDS_PER_MINUTE = 220

/** 阅读时间估算：中日韩文字与拉丁词分别折算后相加，向上取整到分钟；无内容为 0 */
export function estimateReadingMinutes(text: string): number {
  // 连续取段再累加长度（而非逐字匹配）：30 万字的文档不必分配一个 30 万元素的数组
  let cjk = 0
  for (const m of text.matchAll(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
  )) {
    cjk += m[0].length
  }
  const words = text.match(/[A-Za-z0-9]+/g)?.length ?? 0
  const minutes = cjk / CJK_CHARS_PER_MINUTE + words / WORDS_PER_MINUTE
  return minutes > 0 ? Math.ceil(minutes) : 0
}

/** 编码内部标识 → 显示名 */
const ENCODING_LABELS: Record<TextEncoding, string> = {
  'utf-8': 'UTF-8',
  'utf-16le': 'UTF-16LE',
  'utf-16be': 'UTF-16BE',
  gbk: 'GBK',
}

/** 文件元信息文案。新文档没有原始元信息——保存时交给主进程按默认 UTF-8 / LF 写入，这里同口径显示 */
export function formatFileMeta(meta: {
  encoding?: TextEncoding
  bom?: boolean
  lineEnding?: LineEnding
}): string {
  return `${ENCODING_LABELS[meta.encoding ?? 'utf-8']}${meta.bom ? ' BOM' : ''} · ${(meta.lineEnding ?? 'lf').toUpperCase()}`
}

/** 光标位置：所见即所得按「段 / 字」（富文本没有稳定的行概念），源码按真实的「行 / 列」 */
export type CursorPos =
  { kind: 'block'; n: number; col: number } | { kind: 'line'; line: number; col: number }

export function formatCursorPos(pos: CursorPos | null): string {
  if (!pos) return ''
  return pos.kind === 'line'
    ? t('status.posLine', { line: pos.line, col: pos.col })
    : t('status.posBlock', { n: pos.n, col: pos.col })
}

/** 列表节点（ProseMirror / Milkdown 的节点名）：段序号按列表项逐个计 */
const LIST_TYPES = new Set(['bullet_list', 'ordered_list'])

/** blockOrdinal 只用到节点类型名与子节点访问；ProseMirror 的 Node 结构上兼容 */
export interface BlockNode {
  type: { name: string }
  childCount: number
  child(index: number): BlockNode
}

/** 节点占的段数：普通块 1；列表 = 各列表项之和；列表项 = 1 + 其内嵌套列表之和 */
function blockUnits(node: BlockNode): number {
  const name = node.type.name
  if (name === 'list_item') {
    let n = 1
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i)
      if (LIST_TYPES.has(child.type.name)) n += blockUnits(child)
    }
    return n
  }
  if (!LIST_TYPES.has(name)) return 1
  let n = 0
  for (let i = 0; i < node.childCount; i++) n += blockUnits(node.child(i))
  return n
}

/**
 * 所见即所得侧的「段」序号（1 起）：顶层块各计 1，列表按列表项逐个计（嵌套同理），
 * 其余容器（引用、表格）整体算 1。
 *
 * @param node - 文档根节点
 * @param indexPath - 从根到光标所在文本块的子节点下标（ProseMirror 的 $head.index(0..depth-1)）。
 *   顶层间隙按其后一块计；下标越过末尾（文档末尾的间隙）时停在末块
 */
export function blockOrdinal(node: BlockNode, indexPath: number[]): number {
  // 逐层下钻：累计光标所在节点之前各兄弟占的段数，再进入光标所在的节点
  let before = 0
  for (let d = 0; d < indexPath.length; d++) {
    const index = indexPath[d]
    const name = node.type.name
    if (d === 0 || LIST_TYPES.has(name)) {
      // 文档层：顶层块各占自己的段数；列表：逐项计
      for (let i = 0; i < index; i++) before += blockUnits(node.child(i))
    } else if (name === 'list_item' && index > 0) {
      // 列表项内的嵌套列表排在本项自身之后
      before += 1
      for (let i = 0; i < index; i++) {
        const child = node.child(i)
        if (LIST_TYPES.has(child.type.name)) before += blockUnits(child)
      }
    }
    // 末尾的间隙（下标越过最后一个子节点）：没有可进入的块，落在末块上
    if (index >= node.childCount) return before || 1
    node = node.child(index)
    // 文本块没有子节点：其后的下标是行内位置，不再下钻
    if (node.childCount === 0) break
  }
  return before + 1
}

/** 保存流程的一次结果：取消（另存为对话框被关掉）不提示失败，回到按脏状态显示 */
export type SaveOutcome = 'saved' | 'failed' | 'cancelled'

/**
 * 保存状态文案（纯函数）。
 * @param onDisk - 文档是否已落过盘（标签带路径）。从未保存到文件的新文档即使内容与基准一致
 *   （刚新建、或改动全部撤销），磁盘上也没有它，不能显示「已保存」
 */
export function formatSaveState(
  dirty: boolean,
  state: { saving: boolean; failed: boolean; savedAt?: number },
  onDisk = true,
): string {
  if (state.saving) return t('status.saving')
  if (state.failed) return t('status.saveFailed')
  if (dirty) return t('status.unsaved')
  if (!onDisk) return t('status.notOnDisk')
  // 干净文档：本会话保存过带时刻；刚从磁盘打开、未改动过的同样在磁盘上，只显示「已保存」
  return state.savedAt != null
    ? t('status.saved', { time: formatClock(state.savedAt) })
    : t('status.savedClean')
}

/**
 * 保存状态对应的样式类（圆点：保存中 / 未保存 = 强调色，失败 = 错误色，已保存 = 弱化实心，
 * 未落盘 = 弱化空心）
 */
export function saveStateClass(
  dirty: boolean,
  state: { saving: boolean; failed: boolean },
  onDisk = true,
): string {
  if (state.saving) return 'is-saving'
  if (state.failed) return 'is-failed'
  if (dirty) return 'is-dirty'
  return onDisk ? 'is-saved' : 'is-untitled'
}

function formatClock(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// ---------------------------------------------------------------------------
// 状态与 DOM
// ---------------------------------------------------------------------------

/** 当前标签访问器（initStatusBar 注入；注入前恒为无标签） */
let currentTab: () => DocTab | undefined = () => undefined

/** 保存流程中的标签 id */
const savingTabs = new Set<string>()
/** 本会话内保存失败的标签 id（下一次保存成功前持续提示） */
const failedTabs = new Set<string>()
/** 本会话内最近一次保存成功的时刻 */
const savedAt = new Map<string, number>()
/**
 * 「保存中…」是否已到显示时机：写盘通常在毫秒级完成，立即显示会每次自动保存都闪一下
 * （未保存 → 保存中 → 已保存），超过阈值仍未结束才提示
 */
let savingHintVisible = false
let savingTimer: ReturnType<typeof setTimeout> | undefined
const SAVING_HINT_DELAY_MS = 300

let cursor: CursorPos | null = null

function el(id: string): HTMLElement | null {
  return typeof document === 'undefined' ? null : document.getElementById(id)
}

/** 写入文案；空串时整项隐藏，内容未变不写文本节点 */
function setText(id: string, text: string): void {
  const node = el(id)
  if (!node) return
  node.hidden = !text
  if (node.textContent !== text) node.textContent = text
}

/** 整体重绘（编码 / 换行 / 保存状态 / 光标位置；字数与阅读时间由各自的推送函数驱动） */
export function refreshStatusBar(): void {
  if (typeof document === 'undefined') return
  const tab = currentTab()
  setText('status-meta', tab ? formatFileMeta(tab) : '')
  setText('status-pos', formatCursorPos(cursor))
  const save = el('status-save')
  if (!save) return
  if (!tab) {
    save.textContent = ''
    save.hidden = true
    return
  }
  const state = {
    saving: savingHintVisible && savingTabs.has(tab.id),
    failed: failedTabs.has(tab.id),
  }
  // 标签带路径 = 写过磁盘（打开的文件 / 保存或另存为过）；恢复副本与新标签都没有
  const onDisk = !!tab.path
  save.hidden = false
  save.textContent = formatSaveState(tab.dirty, { ...state, savedAt: savedAt.get(tab.id) }, onDisk)
  save.className = `status-item status-save ${saveStateClass(tab.dirty, state, onDisk)}`
}

/**
 * 启动装配（boot 调用一次）：注入标签访问器与「标签状态变化」订阅，应用显示开关并首绘。
 * 标签数据经注入获得而不是直接读 tabs——editor-core 依赖本模块，反向依赖会形成环。
 */
export function initStatusBar(
  getTab: () => DocTab | undefined,
  onTabChanged: (cb: () => void) => void,
): void {
  currentTab = getTab
  onTabChanged(refreshStatusBar)
  applyStatusBarVisibility()
  refreshStatusBar()
}

/**
 * 「显示状态栏」开关应用到 DOM：html.no-status-bar 经 CSS 隐藏状态栏并把高度还给工作区。
 * 挂在 <html> 而非 <body>：public/boot.js 首帧前先按同一键名挂一次，避免启动时状态栏闪现
 */
export function applyStatusBarVisibility(): void {
  document.documentElement.classList.toggle('no-status-bar', !getStatusBarVisible())
}

/** 阅读时间（由 editor-core.updateWordCount 在字数变化时调用）：向上取整到分钟，空文档不显示 */
export function updateReadingTime(markdown: string): void {
  const minutes = estimateReadingMinutes(markdown)
  setText('reading-time', minutes > 0 ? t('status.readingTime', { minutes }) : '')
}

/** 光标位置（由 editor-core 在选区或可编辑侧变化时调用）；无编辑器时传 null 隐藏 */
export function setCursorPosition(pos: CursorPos | null): void {
  cursor = pos
  setText('status-pos', formatCursorPos(pos))
}

/** 保存流程开始（files.ts 在写盘入队前调用）：立即撤下上一轮的失败提示，稍后才显示「保存中…」 */
export function noteSaveStart(tabId: string): void {
  savingTabs.add(tabId)
  failedTabs.delete(tabId)
  savingHintVisible = false
  clearTimeout(savingTimer)
  savingTimer = setTimeout(() => {
    savingHintVisible = true
    refreshStatusBar()
  }, SAVING_HINT_DELAY_MS)
  refreshStatusBar()
}

/** 保存流程结束（files.ts 在成功 / 失败 / 取消时调用） */
export function noteSaveEnd(tabId: string, outcome: SaveOutcome): void {
  clearTimeout(savingTimer)
  savingHintVisible = false
  savingTabs.delete(tabId)
  if (outcome === 'saved') {
    failedTabs.delete(tabId)
    savedAt.set(tabId, Date.now())
  } else if (outcome === 'failed') {
    failedTabs.add(tabId)
  }
  refreshStatusBar()
}
