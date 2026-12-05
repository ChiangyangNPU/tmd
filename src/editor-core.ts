/**
 * 编辑器枢纽：Milkdown 编辑器实例的创建/销毁/重建、源码模式切换、内容取回。
 *
 * 应用状态（标签页、保存、大纲）不直接耦合在这里——通过 setEditorHooks 注入：
 * 文档变更时回调 onMarkdownChange（保存恢复副本/字数/脏标记）与
 * onDocUpdate（大纲刷新），由 main.ts 装配，避免与 tabs 等模块循环依赖。
 */
import { Editor, defaultValueCtx, editorViewCtx, parserCtx, rootCtx } from '@milkdown/kit/core'
import { commonmark, hardbreakFilterNodes } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { history } from '@milkdown/kit/plugin/history'
import { listener, listenerCtx } from '@milkdown/kit/plugin/listener'
import { getMarkdown, replaceRange } from '@milkdown/kit/utils'
import { mathLazyPlugins } from './math-lazy'
import { prismLazy } from './prism-lazy'
import type { EditorView } from '@milkdown/kit/prose/view'
import { Fragment, Slice } from '@milkdown/kit/prose/model'
import {
  Plugin as ProsePlugin,
  NodeSelection,
  TextSelection,
  type Transaction,
} from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { mermaidPlugins } from './mermaid'
import { pasteImage } from './paste-image'
import { pasteHtml } from './paste-html'
import { pasteTsv } from './paste-tsv'
import { findPlugin, findClear, findState, findRefreshAfterReplace, findTextRanges } from './find'
import { taskListClick } from './task-list'
import { tocPlugins, fillTocBlocks } from './toc'
import { rawHtmlPlugins } from './raw-html'
import { markPlugins } from './mark-ext'
import { wikilinkPlugins } from './wikilink'
import { frontmatterInputRule, frontmatterPlugins } from './frontmatter'
import { imageSrcResolver } from './image-resolver'
import { imageAttrsPlugins } from './image-attrs'
import { linkNav } from './link-nav'
import { tableToolbar } from './table-toolbar'
import { aiBubblePlugin } from './ai-popover'
import { tableInputPlugin } from './table-input'
import {
  normalizeEmptyTableCells,
  patchTableHardbreak,
  tableHardbreakPlugin,
} from './table-markdown'
import { patchTextEscaping, pipeBreakEscapingRemark } from './text-escaping'
import { formatKeymap } from './format'
import { focusPlugin } from './writing-modes'
import { collectOutline, renderOutline } from './outline'
import { createSourceEditor, sourceHistory } from './sourcemode'
import type { EditorView as SourceView } from 'codemirror'
import { redo, undo } from '@milkdown/kit/prose/history'
import { t } from './i18n'
import { blockOrdinal, setCursorPosition, updateReadingTime, type CursorPos } from './statusbar'

/** 视图模式：所见即所得 / 纯源码 / 左右分屏（源码 + 所见即所得） */
export type ViewMode = 'wysiwyg' | 'source' | 'split'
/** 分屏中可编辑的一侧：'pm' 所见即所得 / 'cm' 源码 */
export type SplitPane = 'pm' | 'cm'

/** 分屏内容同步的防抖窗口（毫秒）：跟随时略滞后，但避免每次按键全量替换对侧文档 */
const SPLIT_SYNC_DEBOUNCE_MS = 200

/** 当前编辑器实例 */
let editor: Editor | null = null
/** 当前 ProseMirror 视图（供大纲/查找等模块直接操作文档） */
let pmView: EditorView | null = null
/**
 * 视图模式：
 * - wysiwyg：仅所见即所得（默认）
 * - source：仅源码（CodeMirror 整篇编辑）
 * - split：左右分屏，源码与所见即所得并排，其中一侧可编辑、另一侧只读跟随
 */
let viewMode: ViewMode = 'wysiwyg'
/** 分屏中当前可编辑的一侧（'pm' 所见即所得 / 'cm' 源码） */
let activePane: SplitPane = 'pm'
/** 源码侧实例（源码模式与分屏期间存在；分屏只读时为只读实例） */
let cmView: SourceView | null = null
/** 同步中标志：阻断「A 侧改动 → 同步给 B → B 变更回调 → 又同步回 A」的回环 */
let syncing = false
/** 两个方向的同步防抖定时器 */
let pmSyncTimer: number | undefined
let cmSyncTimer: number | undefined

/**
 * 文档变更钩子（main.ts 装配）。
 *
 * 变更分两路通知：onDocDirty 同步回调（O(1)、每键必做——置脏驱动关闭保护与
 * 标签圆点）；onMarkdownChange 由本模块合并调度（O(文档大小) 的序列化在低优
 * 时段执行，见 scheduleMarkdownSync），恢复副本 / 字数统计 / 分屏同步等 O(n)
 * 消费者挂这里。onDocUpdate 同步携带 doc 节点引用（无序列化），大纲等消费
 * 者按需取舍。
 */
interface EditorHooks {
  onDocDirty: () => void
  onMarkdownChange: (markdown: string) => void
  onDocUpdate: (doc: ProseNode) => void
}

let hooks: EditorHooks = { onDocDirty: () => {}, onMarkdownChange: () => {}, onDocUpdate: () => {} }

/** 注入文档变更钩子（main.ts 装配时调用一次） */
export function setEditorHooks(next: EditorHooks) {
  hooks = next
}

// ---------------------------------------------------------------------------
// 变更序列化的低优合并调度
// ---------------------------------------------------------------------------

/** 输入暂停该时长后序列化一次：连续输入期间 O(n) 序列化完全不占输入帧 */
const MD_SYNC_DEBOUNCE_MS = 800
/** 持续输入下恢复副本的最大滞后：超过即强制落一次（与磁盘自动保存 5s 同数量级） */
const MD_SYNC_MAX_STALE_MS = 5000
let mdSyncTimer: number | undefined
/** 本轮合并窗口内首个待处理变更的时间（用于计算是否超过最大滞后） */
let mdSyncFirstPendingAt = Infinity

/**
 * 安排一次「当前文档 → markdown」序列化并回调 onMarkdownChange。
 *
 * milkdown 的 markdownUpdated 回调逐键全量序列化，368K 文档上单次约 90ms，
 * 逐键执行占了大文档输入延迟的大头（实测 78ms）。序列化无法增量，故改为
 * 防抖合并：输入暂停 500ms 后落一次，连续输入期间不占任何输入帧；上限 5s
 * 强制落一次（与磁盘自动保存同数量级），恢复副本不被连续输入饿死。
 */
function scheduleMarkdownSync() {
  const now = performance.now()
  if (mdSyncFirstPendingAt === Infinity) mdSyncFirstPendingAt = now
  // 防抖重排：每次按键推倒重来；自首个待处理变更起超过上限则立即落（防饿死）
  const waited = now - mdSyncFirstPendingAt
  const delay = Math.max(0, Math.min(MD_SYNC_DEBOUNCE_MS, MD_SYNC_MAX_STALE_MS - waited))
  if (mdSyncTimer !== undefined) window.clearTimeout(mdSyncTimer)
  mdSyncTimer = window.setTimeout(runMarkdownSync, delay)
}

/** 立即执行挂起的序列化（防抖到期或最大滞后兜底时调用） */
function runMarkdownSync() {
  mdSyncTimer = undefined
  mdSyncFirstPendingAt = Infinity
  // 编辑器已销毁（换标签 / 关窗的间隙）：跳过本次，不把空串写进恢复副本
  if (!editor) return
  // 以当前编辑侧为权威取串：纯源码 / 分屏源码编辑时 PM 是只读跟随（存在同步
  // 防抖滞后），取 pmMarkdown 会把陈旧内容写进恢复副本与脏比对
  const md = currentMarkdown()
  // 分屏且所见即所得为编辑侧时，把改动同步给只读的源码栏（内部自带防抖）
  syncPmToSource(md)
  hooks.onMarkdownChange(md)
}

/** 立即落掉挂起中的序列化（窗口关闭前调用，保证恢复副本覆盖到最后一次输入） */
export function flushMarkdownSync() {
  if (mdSyncTimer !== undefined) runMarkdownSync()
}

/** 取当前 ProseMirror 视图实例（编辑器未挂载时为 null） */
export function getPmView(): EditorView | null {
  return pmView
}

/**
 * 用 Markdown 文本替换文档中的指定范围（AI 结果落地）。
 *
 * 走 Milkdown 的 replaceRange：先按 Markdown 解析成 Slice，再由 ProseMirror
 * 按目标上下文裁剪（选中句内文本时是行内替换，选中多段时按块替换）。
 * 整个替换是一次事务，Cmd+Z 一步撤销；调用方需保证范围仍指向原内容。
 *
 * @param from - 起始位置（文档坐标）
 * @param to - 结束位置（文档坐标）
 * @param markdown - 替换内容
 * @returns 是否成功派发事务（编辑器缺失或范围越界时返回 false）
 */
export function applyMarkdownRange(from: number, to: number, markdown: string): boolean {
  if (!editor || !pmView) return false
  const size = pmView.state.doc.content.size
  if (from < 0 || to > size || from > to) return false
  editor.action(replaceRange(markdown, { from, to }))
  return true
}

/** 当前是否处于「纯源码」模式（分屏不算：分屏里所见即所得仍是权威编辑区） */
export function isSourceMode(): boolean {
  return viewMode === 'source'
}

/** 当前视图模式 */
export function getViewMode(): ViewMode {
  return viewMode
}

/** 分屏中当前可编辑的一侧 */
export function getSplitActivePane(): SplitPane {
  return activePane
}

/**
 * 所见即所得侧当前是否为「可编辑侧」。
 *
 * 纯源码模式下它整体不可用；分屏中源码为编辑侧时它是只读跟随——
 * 这两种情况下对 ProseMirror 的格式化 / 查找替换要么无处生效，要么会被
 * 下一次源码→所见即所得同步覆盖，调用方（格式菜单、查找栏）应据此跳过。
 */
export function canEditWysiwyg(): boolean {
  return viewMode !== 'source' && activePane === 'pm'
}

/** 视图模式 / 可编辑侧变化订阅者（查找栏据此在模式切换后收尾） */
const viewModeListeners = new Set<() => void>()

/** 订阅视图模式或可编辑侧的变化（无取消订阅需求，生命周期与窗口一致） */
export function onViewModeChange(cb: () => void): void {
  viewModeListeners.add(cb)
}

/** 模式或可编辑侧变化后通知订阅者（状态栏的光标位置先于此同步：口径随可编辑侧切换） */
function notifyViewModeChange() {
  pushCursorPosition()
  for (const cb of viewModeListeners) cb()
}

/** 源码侧 CodeMirror 实例（分屏滚动同步用；无源码栏时为 null） */
export function getSourceView(): SourceView | null {
  return cmView
}

/**
 * 源码栏当前是否可编辑（无实例时视为 true，与创建时的 editable 参数恒同步——
 * 实例不带 Compartment、可编辑性只随重建翻转）。context-menu 据此判断粘贴/剪切
 * 项的可用性：取代读取 CodeMirror 的 editable facet，避免为这一个布尔值静态
 * 引入 CodeMirror 值依赖（CodeMirror 已随 sourcemode 懒加载）。
 */
export function isSourcePaneEditable(): boolean {
  return cmView ? cmEditable : true
}

/**
 * 跳到标题锚：双链 [[目标#标题]] 打开目标文档后调用。
 * 所见即所得侧匹配 heading 节点文本（全等优先、前缀兜底，大小写不敏感）；
 * 源码/分屏源码侧匹配 ATX 标题行。未找到返回 false（停留在文档顶部）。
 */
export function jumpToHeading(heading: string): boolean {
  const key = heading.trim().toLowerCase()
  if (!key) return false
  if (viewMode === 'wysiwyg' || (viewMode === 'split' && activePane === 'pm')) {
    const view = pmView
    if (!view) return false
    let found: number | null = null
    view.state.doc.descendants((node, pos) => {
      if (found != null || node.type.name !== 'heading') return
      const text = node.textContent.trim().toLowerCase()
      if (text === key || text.startsWith(key)) found = pos + 1
    })
    if (found == null) return false
    view.dispatch(
      view.state.tr
        .setSelection(TextSelection.near(view.state.doc.resolve(found)))
        .scrollIntoView(),
    )
    return true
  }
  const cm = cmView
  if (!cm) return false
  const lines = cm.state.doc.toString().split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /^#{1,6}\s+(.+)$/.exec(lines[i])
    if (!m) continue
    const h = m[1].trim().toLowerCase()
    if (h === key || h.startsWith(key)) {
      const line = cm.state.doc.line(i + 1)
      cm.dispatch({ selection: { anchor: line.from }, scrollIntoView: true })
      return true
    }
  }
  return false
}

/** 字数文案（纯函数，显示在底部状态栏）：有选区时展示「已选 / 全文」双数字 */
export function formatWordCount(total: number, selected = 0): string {
  if (selected > 0) return t('editor.wordCountSelected', { selected, total })
  return t('editor.wordCount', { count: total })
}

/** 刷新状态栏字数统计与阅读时间（去空白字符后的长度；selected 为选区去空白字符数） */
export function updateWordCount(markdown: string, selected = 0) {
  const el = document.getElementById('word-count')
  if (el) el.textContent = formatWordCount(markdown.replace(/\s/g, '').length, selected)
  updateReadingTime(markdown)
  // 大文档渲染模式开关（阈值与分帧挂载一致）：视口外的顶层块与列表项跳过
  // 渲染与无障碍树构建（content-visibility，样式见 06-editor-page.css）——
  // 治理 macOS AX 全量遍历超时。挂载（target 全文）与编辑（低优合并回调）
  // 都会经过这里；打印场景由 15-print.css 重置为全量渲染
  document.body.classList.toggle('huge-doc', markdown.length > STREAM_THRESHOLD)
}

// ---------------------------------------------------------------------------
// 选区字数跟踪：选区/文档变化后 150ms 合并刷新一次状态栏（拖拽选择时
// selectionchange 高频，直接刷会抖动）。空选区回落全文计数。
// ---------------------------------------------------------------------------

/** 待刷新的防抖句柄（插件实例内共享） */
let selectionCountTimer: ReturnType<typeof setTimeout> | undefined

const selectionWordCount = $prose(
  () =>
    new ProsePlugin({
      view: () => ({
        update: (view, prevState) => {
          if (prevState.selection.eq(view.state.selection) && prevState.doc.eq(view.state.doc)) {
            return
          }
          // 光标位置只读节点结构（不序列化文档），直接刷新；字数统计仍走防抖
          pushCursorPosition()
          window.clearTimeout(selectionCountTimer)
          selectionCountTimer = setTimeout(() => {
            const { from, to, empty } = view.state.selection
            const selected = empty
              ? 0
              : view.state.doc.textBetween(from, to, ' ', ' ').replace(/\s/g, '').length
            updateWordCount(currentMarkdown(), selected)
          }, 150)
        },
      }),
    }),
)

// ---------------------------------------------------------------------------
// 光标位置（底部状态栏）：所见即所得按「段 / 字」，源码按「行 / 列」，始终跟随可编辑侧。
// ---------------------------------------------------------------------------

/** 所见即所得侧光标位置：段序号见 statusbar.blockOrdinal；字序号 = 段内光标前的字符数 + 1 */
function pmCursorPosition(view: EditorView): CursorPos {
  const selection = view.state.selection
  // 块级节点选中（如独占一段的图片）：$head 落在节点之后，改按节点起点定位
  const $pos = selection instanceof NodeSelection ? selection.$from : selection.$head
  const indexPath: number[] = []
  for (let d = 0; d < $pos.depth; d++) indexPath.push($pos.index(d))
  // 顶层间隙（depth 0）：取其后一块的序号，文档末尾由 blockOrdinal 兜到末块
  if ($pos.depth === 0) indexPath.push($pos.index(0))
  const col = $pos.parent.isTextblock ? $pos.parent.textBetween(0, $pos.parentOffset).length + 1 : 1
  return { kind: 'block', n: blockOrdinal(view.state.doc, indexPath), col }
}

/** 把可编辑侧的光标位置推给状态栏（实例尚未就位时该格先隐藏，就位后再推） */
function pushCursorPosition(): void {
  if (viewMode !== 'wysiwyg' && activePane === 'cm') {
    const cm = cmView
    if (!cm) {
      // 源码栏重建中（CodeMirror 懒加载是异步的）：rebuildSourcePane 就位后会再推
      setCursorPosition(null)
      return
    }
    const head = cm.state.selection.main.head
    const line = cm.state.doc.lineAt(head)
    setCursorPosition({ kind: 'line', line: line.number, col: head - line.from + 1 })
    return
  }
  if (pmView) setCursorPosition(pmCursorPosition(pmView))
}

/**
 * 窗口内菜单「编辑」组的编辑器侧命令：对可编辑侧执行。
 * 撤销 / 重做走编辑器自己的 history 栈（所见即所得 = ProseMirror history，
 * 源码 = CodeMirror history），不能用 document.execCommand('undo')——那是浏览器的撤销栈，
 * ProseMirror 不接管，结果是浏览器直接改 DOM 再被解析回文档，与快捷键的撤销不是同一段历史
 * @param command - undo 撤销 / redo 重做 / select-all 全选
 */
export async function editCommand(command: 'undo' | 'redo' | 'select-all'): Promise<void> {
  if (viewMode !== 'wysiwyg' && activePane === 'cm' && cmView) {
    const cm = cmView
    if (command === 'select-all') {
      cm.dispatch({ selection: { anchor: 0, head: cm.state.doc.length } })
    } else {
      await sourceHistory(cm, command)
    }
    cm.focus()
    return
  }
  const view = pmView
  if (!view) return
  if (command === 'select-all') {
    const { doc } = view.state
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, 0, doc.content.size)))
  } else {
    ;(command === 'undo' ? undo : redo)(view.state, view.dispatch)
  }
  view.focus()
}

/**
 * 创建 Milkdown 编辑器实例并挂载到 #editor。
 *
 * 插件清单：frontmatter 输入规则（单独最先注册：--- 先于水平线规则）、
 * tableHardbreak（表格单元格 hardbreak ⇄ <br /> 双向转换，须早于 commonmark：
 * 先于其空行占位回收把格内 <br> 还原为 break）、
 * commonmark（基础语法；配置 hardbreakFilterNodes 放开表格内 Shift+Enter
 * 硬换行）、gfm（表格/任务列表/脚注）、
 * pipeBreakEscaping（取消段落行首 | 的保守转义，须晚于 gfm）、
 * history（撤销重做）、
 * listener（内容监听）、mermaid（自研图表插件）、prism（代码高亮）、
 * math（KaTeX 公式）、pasteImage（粘贴图片）、pasteHtml（HTML 粘贴转换）、
 * findPlugin（查找高亮）、taskListClick（任务复选框）、toc（目录块）、
 * markExt（==高亮==/^上标^/~下标~，须晚于 gfm：单波浪纠正依赖其 delete 解析）、
 * frontmatter（YAML 元信息块 schema/视图，须晚于 commonmark 注册）、
 * imageSrcResolver（相对路径图片）、linkNav（链接点击跳转）、
 * tableToolbar（表格悬浮工具栏）、
 * tableInput（管道行回车自动成表；Mod-Enter 表格内下方插行，
 * 晚于 gfm）、
 * formatKeymap（格式化快捷键）、
 * focusPlugin（专注模式变暗装饰器）、imageAttrs（图片缩放/对齐）。
 */
async function createEditor(markdown: string): Promise<Editor> {
  return (
    Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, document.getElementById('editor'))
        ctx.set(defaultValueCtx, markdown)
        // 恢复文本转义：milkdown 的 text handler 早退捷径会漏转义表格单元格里的 `|`
        patchTextEscaping(ctx)
        // 表格单元格内 hardbreak 序列化为 <br />（默认 break handler 的物理换行
        // 会被 gfm-table 压扁成空格）；格内 <br> 解析还原由 tableHardbreakPlugin 处理
        patchTableHardbreak(ctx)
        // 允许表格单元格内 Shift+Enter 插入硬换行：commonmark 的 hardbreakFilterPlugin
        // 默认把 table 列为禁区（filterTransaction 直接丢弃插入事务），从过滤名单移除
        // table；code_block 仍保留（代码块内硬换行无意义，由代码块自行处理按键）
        // $ctx 产物是 plugin 函数，SliceType 挂在其 .key 上（update 第二参为 updater）
        ctx.update(hardbreakFilterNodes.key, () => ['code_block'])
        // 文档变更通知拆两路（见 EditorHooks）：置脏同步 O(1)；序列化合并低优调度——
        // markdownUpdated 回调逐键全量 getMarkdown 曾占大文档输入延迟的大头（§26.3）
        ctx.get(listenerCtx).updated((_ctx, doc) => {
          // 流式批次 addToHistory:false，listener 对其不回调——走到这里的
          // docChanged 都是用户编辑。流式窗口内的编辑必须立即原子补全剩余
          // 内容（微任务），随后钩子正常走：置脏、恢复副本、低优序列化——
          // 否则窗口内的编辑无脏标记、无恢复副本，页面级异常会无声丢失
          // （mac 补充验证的数据丢失即源于此）
          if (streamActive) queueMicrotask(() => finalizeStreamNow())
          hooks.onDocDirty()
          hooks.onDocUpdate(doc)
          scheduleMarkdownSync()
        })
      })
      // 仅输入规则最先注册：文档开头输入 --- 要先于 commonmark 的水平线规则
      // （二者同匹配 ---，InputRule 按注册顺序首个生效）。schema 等其余部分
      // 不能提前：frontmatter 是 block 节点，先注册会被空文档自动补块误选
      .use(frontmatterInputRule)
      // 表格单元格硬换行双向转换（break ⇄ <br />）。必须早于 commonmark 注册：
      // 其 remarkPreserveEmptyLinePlugin 会删除所有 <br> html 节点，本插件需先
      // 把表格内有内容单元格的 <br> 还原为 break（详见 table-markdown.ts）
      .use(tableHardbreakPlugin)
      .use(commonmark)
      .use(gfm)
      // 取消普通段落行首「| 」的保守反斜杠转义（须晚于 gfm：过滤其注册的
      // unsafe 规则，详见 text-escaping.ts 修复二）
      .use(pipeBreakEscapingRemark)
      .use(history)
      .use(listener)
      .use(selectionWordCount)
      .use(mermaidPlugins)
      .use(prismLazy)
      .use(mathLazyPlugins)
      .use(pasteImage)
      .use(pasteHtml)
      .use(pasteTsv)
      .use(findPlugin)
      .use(taskListClick)
      .use(tocPlugins)
      // 块级原生 HTML：须晚于 tocPlugins（先让 <!-- TOC --> 区间被识别为目录块）
      .use(rawHtmlPlugins)
      // 扩展行内标记：晚于 gfm（~x~ 纠正依赖 remark-gfm 的 delete 词法解析）
      .use(markPlugins)
      // 双链语法：[[目标]] / [[目标|别名]] / [[目标#标题]]（晚于 gfm 注册，
      // 依赖其 delete 词法与 footnote_reference 同款行内原子节点模式）
      .use(wikilinkPlugins)
      // front matter 的 schema/remark/view（其输入规则已在最前面单独注册）
      .use(frontmatterPlugins)
      .use(imageSrcResolver)
      // 图片缩放/对齐：schema 扩展必须晚于 commonmark 注册（同名覆盖）
      .use(imageAttrsPlugins)
      .use(linkNav)
      .use(tableToolbar)
      // AI 选区气泡：随事务同步显隐，流式结果只在浮层预览、确认后才替换正文
      .use(aiBubblePlugin)
      // 表格快捷按键：段落管道行回车即转真表格；
      // Mod-Enter（Ctrl/Cmd+Enter）在表格内当前行下方插入空行
      .use(tableInputPlugin)
      .use(formatKeymap)
      .use(focusPlugin)
      .create()
  )
}

// ---------------------------------------------------------------------------
// 大文档分帧挂载
// ---------------------------------------------------------------------------

/** 超过该字符数的文档走分帧挂载：编辑器先以空文档立即可用，内容分帧追加 */
const STREAM_THRESHOLD = 200_000
/**
 * 单批追加的文本量上限。DOM 构建发生在 dispatch 内（同步、不可中断），
 * 帧预算靠限制每批文本量实现；批间固定开销（事务 + 装饰重扫）随批数线性
 * 增长，16K 字符在「单帧 DOM 成本」与「批数开销」之间取衡。
 */
const STREAM_BATCH_CHARS = 16_000
/**
 * 流式批次事务的标记。批次一律 addToHistory:false（不进撤销历史），而
 * milkdown listener 对 addToHistory:false 的事务不回调 updated——批次对
 * 变更钩子天然静默；该 meta 再用于 finalize 补全事务的自抑（避免
 * finalize 的 dispatch 递归触发自身）。
 */
const STREAM_APPEND_META = 'tmd-appending'

let streamSeq = 0
/** 流式进行中（beginStreamContent → 补齐完成/取消/finalize） */
let streamActive = false
/**
 * 流式目标全文。仅在「解析窗口」（mountEditor 之后、首批落账本之前）作为
 * currentMarkdown 的权威返回——彼时编辑器为空且无账本可 finalize；首批
 * 落地后改由 finalizeStreamNow 补全，不再使用。
 */
let streamTarget: string | null = null
/**
 * 批量插入状态账本。流式期间任何 currentMarkdown 消费都会触发
 * finalizeStreamNow 据此把剩余原子一次性补全——保证自动保存/切标签/恢复
 * 副本永远拿到全量文档，不存在「半截文档落盘」的窗口。
 */
let streamSession: {
  atoms: StreamAtom[]
  index: number
  cursor: number
  listEnd: number
  openList: ProseNode | null
  pendingFirst: boolean
} | null = null

/** 取消在途分帧追加（新一轮挂载/重建/销毁/整段替换前调用） */
function cancelStreamContent(): void {
  streamSeq++
  streamActive = false
  streamTarget = null
  streamSession = null
}

/** 帧间让出：rAF 对齐绘制节奏；不可见时 rAF 停摆，50ms setTimeout 兜底续流 */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve())
    window.setTimeout(resolve, 50)
  })
}

/** 单批/补全共用的逐原子插入。st 为可变位置账本（cursor/listEnd/openList/
 *  pendingFirst 随插入推进），由调用方保证其与事务当前文档状态一致。 */
function insertAtoms(
  tr: Transaction,
  atoms: StreamAtom[],
  st: { cursor: number; listEnd: number; openList: ProseNode | null; pendingFirst: boolean },
): void {
  for (const a of atoms) {
    const replaceMount = st.pendingFirst
    if (a.parent === null) {
      const node = a.node
      if (replaceMount) {
        // 挂载时空段落被首批替换；若用户已抢先在空文档里打字（解析窗口内），
        // 保留其内容、改为尾部追加，绝不覆盖用户输入
        const emptyMount = tr.doc.childCount === 1 && isEmptyTextblock(tr.doc.firstChild)
        if (emptyMount) tr.replaceWith(0, 1, node)
        else if (tr.doc.childCount > 0) tr.insert(tr.doc.content.size, node)
        else tr.replaceWith(0, 0, node)
        st.cursor = tr.doc.content.size
        st.pendingFirst = false
      } else {
        tr.insert(st.cursor, node)
        st.cursor += node.nodeSize
      }
      st.openList = null
      st.listEnd = -1
      continue
    }
    if (st.openList === a.parent && st.listEnd >= 0) {
      // 续写：插到已打开列表内容末尾（闭合边界前）
      tr.insert(st.listEnd - 1, a.node)
      st.listEnd += a.node.nodeSize
      continue
    }
    // 打开新列表：插入仅含当前 li 的列表副本（attrs 保自原解析节点，
    // 后续 li 按位置续进同一列表，序列化结构与全量解析一致）
    const list = a.parent.type.create(a.parent.attrs, Fragment.fromArray([a.node]))
    if (replaceMount) {
      const emptyMount = tr.doc.childCount === 1 && isEmptyTextblock(tr.doc.firstChild)
      if (emptyMount) tr.replaceWith(0, 1, list)
      else if (tr.doc.childCount > 0) tr.insert(tr.doc.content.size, list)
      else tr.replaceWith(0, 0, list)
      st.pendingFirst = false
    } else {
      tr.insert(st.cursor, list)
    }
    st.listEnd = st.cursor + list.nodeSize
    st.cursor = st.listEnd
    st.openList = a.parent
  }
}

/** 挂载空段判定：唯一子节点且为无内容的文本块 */
function isEmptyTextblock(node: ProseNode | null): boolean {
  return !!node && node.isTextblock && node.content.size === 0
}

/**
 * 用户在流式窗口内编辑（或任何内容消费到来）时调用：取消分帧并把剩余
 * 原子一次事务原子补全——文档即刻回到全量正常态，此后置脏/恢复副本/
 * 撤销历史/自动保存全部走正常路径。这是流式窗口内用户编辑的保护基石：
 * 流式批次对变更钩子天然静默（addToHistory:false 不进 listener），若无
 * 此补全，窗口内的编辑无脏标记、无恢复副本，页面级异常会无声丢失。
 */
function finalizeStreamNow(): void {
  const s = streamSession
  if (!s) return
  const rest = s.atoms.slice(s.index)
  streamSeq++
  streamActive = false
  streamTarget = null
  streamSession = null
  const view = pmView
  if (!view || rest.length === 0) return
  try {
    const tr = view.state.tr
    tr.setMeta(STREAM_APPEND_META, true)
    tr.setMeta('addToHistory', false)
    insertAtoms(tr, rest, s)
    view.dispatch(tr)
  } catch (err) {
    // 位置账本被并发编辑打乱（微任务竞态，极罕）：退化为序列化往返整树
    // 替换——已流式部分与用户编辑都在实时文档里，内容保真；撤销历史与
    // 光标丢失（记录日志留痕，发生即需排查）
    console.error('[tmd] 分帧挂载补全失败，退化为整树替换', err)
    applyMarkdownToPm(pmMarkdown())
  }
  // 补全后补一次内容通知（成功路径的补全事务带 meta 不触发 listener；
  // 恢复副本/字数/大纲此刻落到全量+用户编辑）
  scheduleMarkdownSync()
}

/**
 * 大文档分帧挂载入口：全量解析一次（数据层构建，无 DOM），顶层块按批插入。
 * 打开大文档从「主线程卡死 1 秒以上」变为「空编辑器立即可用、内容数百毫秒
 * 内分帧补齐」。
 *
 * 竞态安全：seq 在销毁/新一轮重建/AI 整段替换时递增，在途批次自弃；用户
 * 编辑经 updated 钩子的 finalizeStreamNow 原子补全（见 createEditor）。
 */
function beginStreamContent(markdown: string): void {
  const seq = ++streamSeq
  streamActive = true
  streamTarget = markdown
  // 下一轮宏任务再解析：让 mountEditor 先返回、启动序列与首帧绘制先行，
  // 解析长任务不挡「编辑器已可用」的首屏
  window.setTimeout(() => void streamAppend(markdown, seq), 0)
}

/** 可按子块续写的容器：超大列表（真实长笔记与长基准文档的常见形态）——
 *  整节点插入会让 DOM 构建退化成一次成型，按 li 分批才能压住单帧成本 */
function isSplittableContainer(node: ProseNode): boolean {
  return node.type.name === 'bullet_list' || node.type.name === 'ordered_list'
}

/** 原子序列项：parent=null 自包含顶层块；parent=列表 → node 是待续写的 li */
type StreamAtom = { parent: ProseNode | null; node: ProseNode }

async function streamAppend(markdown: string, seq: number): Promise<void> {
  if (seq !== streamSeq || !editor) return
  const parsed = editor.action((ctx) => ctx.get(parserCtx)(markdown))
  if (!parsed) {
    // 解析失败：必须摘掉流式标记，否则 currentMarkdown 永远返回 target
    cancelStreamContent()
    return
  }
  // 展开为原子序列：超过单批预算的列表拆成 li（parent 引用原列表节点，
  // 续写批插入已打开列表内部，序号随位置自动连续）；其余顶层块整体插入
  const atoms: StreamAtom[] = []
  parsed.content.forEach((top: ProseNode) => {
    if (top.textContent.length > STREAM_BATCH_CHARS && isSplittableContainer(top)) {
      top.content.forEach((li: ProseNode) => atoms.push({ parent: top, node: li }))
    } else {
      atoms.push({ parent: null, node: top })
    }
  })
  streamSession = { atoms, index: 0, cursor: 0, listEnd: -1, openList: null, pendingFirst: true }
  // null 检查必须在循环条件内：await nextFrame() 期间用户编辑可能触发
  // finalizeStreamNow（session 置空 + seq 递增），恢复点先判空再判 seq
  while (streamSession && streamSession.index < atoms.length) {
    if (seq !== streamSeq || !editor || !pmView) return
    const s = streamSession
    // 按文本量凑批：DOM 构建成本与文本量近似线性
    let batchChars = 0
    const batch: StreamAtom[] = []
    while (s.index < atoms.length && batchChars < STREAM_BATCH_CHARS) {
      const a = atoms[s.index++]
      batch.push(a)
      batchChars += a.node.textContent.length + 1
    }
    const view = pmView
    if (!view) return
    const tr = view.state.tr
    tr.setMeta(STREAM_APPEND_META, true)
    // 分帧不是用户编辑：不进撤销历史（否则 Ctrl+Z 会撤掉分帧内容）
    tr.setMeta('addToHistory', false)
    try {
      insertAtoms(tr, batch, s)
      view.dispatch(tr)
    } catch (err) {
      // 分帧追加失败不静默：摘标记（currentMarkdown 回到实时文档）并留痕
      cancelStreamContent()
      console.error('[tmd] 分帧挂载追加失败', err)
      return
    }
    await nextFrame()
  }
  // 补齐完成：摘流式标记 + 一次完整内容通知（恢复副本/字数/大纲/脏比对
  // 落到全量；内容与磁盘一致，不会置脏）
  cancelStreamContent()
  scheduleMarkdownSync()
}

/** 创建编辑器并挂载（启动时用） */
export async function mountEditor(markdown: string): Promise<void> {
  if (markdown.length > STREAM_THRESHOLD) {
    // 大文档：空文档先挂载立即可用，内容分帧补齐（见 beginStreamContent）
    editor = await createEditor('')
    editor.action((ctx) => {
      pmView = ctx.get(editorViewCtx)
    })
    beginStreamContent(markdown)
  } else {
    editor = await createEditor(markdown)
    editor.action((ctx) => {
      pmView = ctx.get(editorViewCtx)
    })
  }
  pushCursorPosition()
}

/** 销毁当前编辑器（关闭最后一个标签时用） */
export async function destroyEditor() {
  cancelStreamContent()
  await editor?.destroy()
  editor = null
  pmView = null
  setCursorPosition(null)
}

/** 重建编辑器时的可选行为（滚动保持/恢复） */
export interface ReplaceOptions {
  /** 重建前后内容相同（退出源码模式）时保持滚动位置：锁定 #editor 高度防塌陷 */
  preserveScroll?: boolean
  /** 目标滚动位置（切换标签恢复用）；异步内容增高导致位置被钳回时延迟校正一次 */
  scrollTop?: number
}

/** 重建序号：让异步收尾（rAF 解锁 / 延迟校正）能识别自己是否已过期 */
let replaceSeq = 0

/** 串行化：快速连续切换标签/打开文件时避免并发重建互相踩踏（产生多个编辑器实例） */
let replaceQueue: Promise<void> = Promise.resolve()

/**
 * 重建编辑器：销毁旧实例并用新文档挂载。
 * 入队串行执行，避免并发重建踩踏；失败不阻断队列，但错误透传给本次调用方
 * （激活/打开/恢复各自有用户可见的失败处理）。
 * @param markdown - 新文档内容
 * @param options - 滚动位置保持/恢复选项
 * @returns 本次重建完成的 Promise（失败时 reject）
 */
export function replaceEditor(markdown: string, options: ReplaceOptions = {}): Promise<void> {
  const run = replaceQueue.then(() => doReplaceEditor(markdown, options))
  // 队列保活：本轮失败只记日志，后续重建照常排队。返回值必须是不带 catch
  // 的 run——此前返回的是带 catch 的链，调用方永远 resolve，标签已激活而
  // 编辑器处于销毁态时后续 pmMarkdown() 等全部静默落空
  replaceQueue = run.catch((err) => console.error('[tmd] 编辑器重建失败', err))
  return run
}

/**
 * 销毁当前编辑器并用新文档重建（打开文件 / 切换标签 / 退出源码模式共用）。
 * preserveScroll：重建期间锁定 #editor 高度，防止内容塌陷导致滚动条闪烁、
 * scrollTop 被归零。新编辑器刚挂载时图片未解码、mermaid 未渲染，内容高度会
 * 先矮后高，所以锁定要持续到内容高度补回原值为止。
 */
async function doReplaceEditor(markdown: string, options: ReplaceOptions) {
  const { preserveScroll = false, scrollTop } = options
  const seq = ++replaceSeq
  const scrollEl = document.querySelector('.page-scroll') as HTMLElement | null
  const editorEl = document.getElementById('editor')
  const prevTop = scrollTop ?? scrollEl?.scrollTop ?? 0
  const prevHeight = editorEl?.offsetHeight ?? 0

  if (preserveScroll && editorEl && prevHeight > 0) {
    editorEl.style.minHeight = `${prevHeight}px`
  }

  // 换文档（切标签 / 打开文件 / 历史恢复）：查找栏保持打开时按新文档重算匹配——
  // 匹配坐标属于旧文档，清掉后若仍持有关键词，重算一次避免「框里有词却无高亮」
  const prevFind = findState()
  findClear(pmView)
  await editor?.destroy()
  // 先清引用再重建：createEditor 抛出时 editor 不能仍指向已销毁的旧实例
  //（后续 pmMarkdown()/currentMarkdown() 会对销毁实例调 action 直接抛错）
  editor = null
  pmView = null
  // 在途分帧追加随旧实例一并作废（新一轮重建接管）
  cancelStreamContent()
  // 大文档：空文档先挂载立即可用，内容分帧补齐；小文档走原路径
  const streaming = markdown.length > STREAM_THRESHOLD
  editor = await createEditor(streaming ? '' : markdown)
  const nextView = editor.action((ctx) => ctx.get(editorViewCtx))
  pmView = nextView
  if (streaming) beginStreamContent(markdown)
  updateWordCount(markdown)
  pushCursorPosition()
  const list = document.getElementById('outline-list')
  if (list && pmView) renderOutline(list, collectOutline(pmView.state.doc), pmView)
  // 重建后重新应用视图模式：分屏/源码下切换标签应保持该模式，源码栏内容换成新文档
  reapplyViewMode()
  if (nextView) findRefreshAfterReplace(nextView, prevFind.query, prevFind.options)

  if (preserveScroll && editorEl) {
    const inner = editorEl.firstElementChild as HTMLElement | null
    const deadline = performance.now() + 1500
    const unlock = () => {
      // 已有更新的重建接管：放弃本轮的解锁与滚动恢复
      if (seq !== replaceSeq) return
      const caughtUp = inner ? inner.offsetHeight >= prevHeight - 1 : true
      if (!caughtUp && performance.now() < deadline) {
        requestAnimationFrame(unlock)
        return
      }
      editorEl.style.minHeight = ''
      if (scrollEl) scrollEl.scrollTop = prevTop
    }
    requestAnimationFrame(unlock)
  } else if (scrollTop != null && scrollEl) {
    // 目标滚动位置：立即恢复；若异步内容（图片解码/mermaid 渲染）尚未增高，
    // scrollTop 会被钳到更小值，500ms 后校正一次。用户主动滚动（滚轮/拖拽/
    // 键盘）或已有更新的重建时放弃校正，避免与用户操作打架
    scrollEl.scrollTop = prevTop
    let cancelled = false
    const cancel = () => {
      cancelled = true
      for (const type of ['wheel', 'pointerdown', 'keydown'])
        scrollEl.removeEventListener(type, cancel)
    }
    for (const type of ['wheel', 'pointerdown', 'keydown'])
      scrollEl.addEventListener(type, cancel, { passive: true })
    window.setTimeout(() => {
      for (const type of ['wheel', 'pointerdown', 'keydown'])
        scrollEl.removeEventListener(type, cancel)
      if (!cancelled && seq === replaceSeq && scrollEl.scrollTop < prevTop)
        scrollEl.scrollTop = prevTop
    }, 500)
  }
}

/**
 * 取当前编辑器内容的 markdown 文本。
 * 源码为编辑侧时（纯源码模式，或分屏中源码为主要编辑区）以 CodeMirror 内容为准
 * ——所见即所得侧此时是只读跟随，存在同步防抖延迟。
 */
export function currentMarkdown(): string {
  // 流式未完成时的内容消费（自动保存/切标签/另存/恢复副本）都需要全量
  // 文档：有账本先 finalize 同步补全（位置账本新鲜，无并发编辑窗口）；
  // 解析窗口（账本未建）返回 target 全文。消费方永远看不到半截文档
  if (streamActive) {
    if (streamSession) finalizeStreamNow()
    else return streamTarget ?? ''
  }
  if (cmView && (viewMode === 'source' || (viewMode === 'split' && activePane === 'cm'))) {
    return cmView.state.doc.toString()
  }
  return pmMarkdown()
}

/**
 * 所见即所得侧的 markdown（不带源码侧分支）。
 *
 * 与 currentMarkdown 分开是必要的：把源码侧改动「并回」所见即所得前要比较两者，
 * 若用 currentMarkdown 比较，在源码为编辑侧时它返回的就是源码内容，比较必然相等、
 * 于是永远不并回——切换模式时用户的源码改动会丢。
 */
function pmMarkdown(): string {
  const markdown = editor?.action(getMarkdown()) ?? ''
  // toc 节点序列化为空注释占位，此处按当前文档标题填充为真实链接列表
  const filled = pmView ? fillTocBlocks(markdown, pmView.state.doc) : markdown
  // 空表格单元格的 <br /> 占位清空（milkdown 空段落补偿，见 table-markdown.ts）
  return normalizeEmptyTableCells(filled)
}

/**
 * 切换视图模式（所见即所得 / 纯源码 / 左右分屏）。
 *
 * 切换前若源码侧是编辑侧，先把源码改动并回所见即所得（它是文档权威，重建编辑器
 * 也以它为准）；源码栏的可编辑性写在创建时的 facet 里，故按目标模式重建实例。
 */
export function setViewMode(mode: ViewMode) {
  if (mode === viewMode) return
  const srcEl = document.getElementById('src-editor')
  if (!srcEl) return

  // 离开「源码为编辑侧」的场景：内容并回所见即所得，不丢用户刚写的源码
  // （比较对象取所见即所得侧，不能用 currentMarkdown——那时它返回的正是源码内容）
  if (viewMode !== 'wysiwyg' && activePane === 'cm' && cmView) {
    const markdown = cmView.state.doc.toString()
    if (markdown !== pmMarkdown()) applyMarkdownToPm(markdown)
  }

  viewMode = mode
  activePane = mode === 'source' ? 'cm' : 'pm'
  reapplyViewMode()
  updateViewSwitch()
  notifyViewModeChange()
}

/** 编辑器重建 / 视图模式切换后重新应用：源码栏内容跟随当前文档，布局与可编辑性重设 */
function reapplyViewMode() {
  disposeSourcePane()
  // 懒加载下重建异步：fire-and-forget，布局与 PM 侧可编辑性无需等它
  if (viewMode !== 'wysiwyg') void rebuildSourcePane()
  applyViewLayout()
  applyEditableState()
}

/** 兼容入口：源码模式开关（true → 纯源码，false → 所见即所得） */
export function setSourceMode(on: boolean) {
  setViewMode(on ? 'source' : 'wysiwyg')
}

/**
 * 分屏中切换可编辑侧（点哪一侧，哪一侧就可编辑）。
 *
 * 换边前先把当前编辑侧的改动并过去；源码侧可编辑性写在创建时的 facet 里，
 * 故重建源码栏——重建前记下滚动位置与点击处的文档位置，重建后恢复，
 * 避免「点过去后光标跳回开头」。
 *
 * @param pane - 目标可编辑侧
 * @param coords - 点击坐标（用于把光标落到点中的位置，可省略）
 */
export async function setSplitActivePane(pane: SplitPane, coords?: { x: number; y: number }) {
  if (viewMode !== 'split' || pane === activePane) return
  if (activePane === 'cm' && cmView) {
    const markdown = cmView.state.doc.toString()
    if (markdown !== pmMarkdown()) applyMarkdownToPm(markdown)
  }
  const caret = pane === 'cm' && cmView && coords ? cmView.posAtCoords(coords) : null
  activePane = pane
  // CodeMirror 懒加载使重建异步：await 后再恢复光标，避免「点过去后光标跳回开头」
  await rebuildSourcePane()
  applyEditableState()
  if (caret != null && cmView) {
    cmView.dispatch({ selection: { anchor: caret } })
    cmView.focus()
  }
  notifyViewModeChange()
}

/** 销毁源码栏实例并清空容器（切换模式 / 重建编辑器时调用） */
function disposeSourcePane() {
  // 使在途的异步重建过期：其完成结果按代次核对后自毁，不会复活已清空的容器
  rebuildSeq++
  window.clearTimeout(pmSyncTimer)
  window.clearTimeout(cmSyncTimer)
  cmView?.destroy()
  cmView = null
  const srcEl = document.getElementById('src-editor')
  if (srcEl) srcEl.textContent = ''
}

/** 源码栏重建代次：dispose 与新一轮重建都递增，过期的异步完成结果自毁丢弃 */
let rebuildSeq = 0
/** 当前源码实例的可编辑侧标记（与最近一次创建参数同步；见 isSourcePaneEditable） */
let cmEditable = true

/**
 * 按当前视图模式与可编辑侧重建源码栏（内容沿用现有实例，实例不存在时取实时文档）。
 * 只有「纯源码」或「分屏且源码为编辑侧」才创建可编辑实例，其余为只读跟随。
 *
 * CodeMirror 模块经 sourcemode 壳懒加载，创建是异步的：期间可能有 dispose /
 * 新一轮重建插入（快速切模式、切标签），完成后按代次核对——过期实例当场销毁。
 */
async function rebuildSourcePane() {
  const seq = ++rebuildSeq
  const srcEl = document.getElementById('src-editor')
  if (!srcEl) return
  const markdown = cmView ? cmView.state.doc.toString() : currentMarkdown()
  const scrollTop = cmView?.scrollDOM.scrollTop ?? 0
  cmView?.destroy()
  srcEl.textContent = ''
  const editable = viewMode === 'source' || activePane === 'cm'
  try {
    const view = await createSourceEditor(
      srcEl,
      markdown,
      editable,
      onSourceChange,
      pushCursorPosition,
    )
    if (seq !== rebuildSeq) {
      view.destroy()
      return
    }
    cmView = view
    cmEditable = editable
    view.scrollDOM.scrollTop = scrollTop
    // 源码栏刚就位：模式切换时推过的位置因实例未建好被隐藏，这里补上
    pushCursorPosition()
    // huge-doc 分屏：源码栏从 AX 树摘除——WebKit 对「双大 contenteditable」
    // 的 AXTitleUIElement 解析在 30 万字符级超时（mac 补充验证判别矩阵：
    // 纯 WYSIWYG 3.6s 可用、分屏 8s 必超时、c-v 剪枝无效），分屏下 PM 侧
    // 提供完整无障碍路径。纯源码模式（Ctrl+E）不摘——那是唯一编辑面。
    // 已知取舍：隐藏后 VoiceOver 不播报源码栏（鼠标操作不受影响）
    const srcPane = document.getElementById('src-pane')
    if (srcPane) {
      srcPane.setAttribute(
        'aria-hidden',
        document.body.classList.contains('huge-doc') && viewMode === 'split' ? 'true' : 'false',
      )
    }
  } catch (err) {
    // 嵌入式资产下模块装载近乎不可能失败；兜底只记日志，源码栏保持空白不崩
    console.error('[tmd] 源码编辑器模块加载失败', err)
  }
}

/** 按当前视图模式应用布局（哪一栏可见、分隔条是否出现、body 上的模式类） */
function applyViewLayout() {
  const pmScroll = document.querySelector('.page-scroll')
  const srcPane = document.getElementById('src-pane')
  const divider = document.getElementById('split-divider')
  const isSource = viewMode === 'source'
  if (pmScroll instanceof HTMLElement) pmScroll.hidden = isSource
  if (srcPane) srcPane.hidden = viewMode === 'wysiwyg'
  if (divider) divider.hidden = viewMode !== 'split'
  document.body.classList.toggle('view-source', isSource)
  document.body.classList.toggle('view-split', viewMode === 'split')
  // 源码模式：PM 编辑器保留（仅隐藏），插件 view 不会触发 destroy，
  // 表格工具栏需显式隐藏
  if (isSource) document.getElementById('table-toolbar')?.setAttribute('hidden', '')
}

/** 应用两栏可编辑性：分屏时仅 activePane 一侧可编辑，另一侧只读跟随 */
function applyEditableState() {
  const pmEditable = !(viewMode === 'split' && activePane === 'cm')
  pmView?.setProps({ editable: () => pmEditable })
}

/**
 * 同步工具栏视图切换（编辑 / 分屏 / 源码分段控件）的按下态：
 * 三段与 viewMode 一一对应，aria-pressed 由样式表映射为高亮（分屏时按下的仍是「分屏」段，
 * 与可编辑侧无关）
 */
function updateViewSwitch() {
  const segmentIds: Record<ViewMode, string> = {
    wysiwyg: 'view-wysiwyg-btn',
    split: 'view-split-btn',
    source: 'source-mode-btn',
  }
  for (const [mode, id] of Object.entries(segmentIds)) {
    document.getElementById(id)?.setAttribute('aria-pressed', String(mode === viewMode))
  }
}

/** 分屏（所见即所得为编辑侧）时，把改动防抖同步给只读的源码栏 */
function syncPmToSource(markdown: string) {
  if (viewMode !== 'split' || activePane !== 'pm' || !cmView) return
  window.clearTimeout(pmSyncTimer)
  pmSyncTimer = window.setTimeout(() => {
    if (viewMode !== 'split' || activePane !== 'pm' || !cmView) return
    if (cmView.state.doc.toString() === markdown) return
    syncing = true
    try {
      cmView.dispatch({ changes: { from: 0, to: cmView.state.doc.length, insert: markdown } })
    } finally {
      syncing = false
    }
  }, SPLIT_SYNC_DEBOUNCE_MS)
}

/**
 * 源码栏变更回调。
 *
 * 源码侧编辑是真实编辑：置脏与恢复副本调度在此补位——脏标记与恢复副本的
 * 唯一数据源原本只有 PM 的 listener.updated，纯源码模式下 PM 不感知源码变更，
 * 缺口的后果是关闭标签不弹确认、崩溃恢复到进源码模式前的陈旧内容、退出清副本。
 * （内容取串由 runMarkdownSync 经 currentMarkdown() 完成，天然以源码为权威。）
 * 分屏且源码为编辑侧时，另防抖把改动推给只读的所见即所得侧。
 */
function onSourceChange(markdown: string) {
  if (syncing) return
  hooks.onDocDirty()
  scheduleMarkdownSync()
  if (viewMode !== 'split' || activePane !== 'cm') return
  window.clearTimeout(cmSyncTimer)
  cmSyncTimer = window.setTimeout(() => {
    if (viewMode !== 'split' || activePane !== 'cm') return
    syncing = true
    try {
      applyMarkdownToPm(markdown)
    } finally {
      syncing = false
    }
  }, SPLIT_SYNC_DEBOUNCE_MS)
}

/**
 * 用 markdown 原地替换所见即所得文档（不重建编辑器，保住滚动位置与撤销历史）。
 * 走 parser + Slice 事务（与 Milkdown 的 replaceAll 同源），并标记不进撤销历史
 * ——它由只读跟随或模式切换产生，不该占用用户的撤销位。
 */
function applyMarkdownToPm(markdown: string) {
  const view = pmView
  if (!editor || !view) return
  // 整段替换以用户内容为权威：取消在途分帧追加，避免余量继续插到替换后
  // 的文档尾部造成内容重复
  cancelStreamContent()
  try {
    editor.action((ctx) => {
      const doc = ctx.get(parserCtx)(markdown)
      if (!doc) return
      view.dispatch(
        view.state.tr
          .replace(0, view.state.doc.content.size, new Slice(doc.content, 0, 0))
          .setMeta('addToHistory', false),
      )
    })
  } catch (err) {
    console.error('[tmd] 同步到所见即所得失败', err)
  }
}

/**
 * 源码模式：定位到关键词的第 occurrence 个匹配，选中并滚入视野。
 *
 * 与所见即所得路径同一策略——不用主进程返回的磁盘行号，而是在实时文档内
 * 重新匹配取第 N 个：进入源码模式前 markdown 经过序列化（空行、语法字符会
 * 被规范化），且源码文档可被继续编辑，行号未必与磁盘文件一致。
 * 滚动交给 CodeMirror：其 scrollRectIntoView 会向上寻找可滚动祖先并滚动之
 * （源码模式下 #src-editor 的 height:100% 对自动高度的父级不生效，CM 自身
 * 的 scroller 不产生滚动，实际滚动的是 .page-scroll），故无需手工算滚动量，
 * 与 ProseMirror 侧必须手动算滚动量不同。
 * @param query - 搜索关键词（大小写不敏感）
 * @param occurrence - 目标匹配在文档内的序号（1 起始）；匹配数不足时退回最后一个
 * @returns 是否成功定位（非源码模式、关键词为空或无匹配时为 false）
 */
export function jumpToSourceMatch(query: string, occurrence: number): boolean {
  if (!isSourceMode() || !cmView) return false
  const ranges = findTextRanges(cmView.state.doc.toString(), query)
  if (!ranges.length) return false
  const target = ranges[Math.min(Math.max(occurrence, 1), ranges.length) - 1]
  cmView.dispatch({
    selection: { anchor: target.from, head: target.to },
    scrollIntoView: true,
  })
  cmView.focus()
  return true
}
