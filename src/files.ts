/**
 * 文件操作：打开 / 保存 / 文件夹树 / 最近列表（桌面壳原生对话框 + 浏览器降级）。
 *
 * 依赖 tabs（访问器与激活/新建）、editor-core（重建编辑器）、store（最近列表
 * 与恢复副本）、filetree（纯渲染）。
 */
import { native } from './native'
import type { LineEnding, TextEncoding, TextFileMeta } from './native'
import { replaceEditor, currentMarkdown, flushMarkdownSync } from './editor-core'
import { allowImageDir } from './image-resolver'
import {
  activeTab,
  activateTab,
  newTab,
  renderTabs,
  updateTitle,
  findByPath,
  blankTab,
  hasDirty,
  isTabOpen,
  syncDirtyWith,
  normalizeForDirtyCompare,
  listTabs,
  setOnTabsSetChanged,
  setOnActiveTabChanged,
  type DocTab,
} from './tabs'
import {
  pushRecent,
  recentList,
  clearRecent,
  removeRecent,
  clearDoc,
  folderList,
  pushFolder,
  removeFolder,
  clearFolders,
} from './store'
import {
  renderRecent,
  renderFolders,
  beginInlineCreate,
  beginRename,
  type FolderMenuTarget,
  type FileEntry,
} from './filetree'
import { invalidateWikiIndex, wikiIndexOnSave, getWikiLinks } from './wikilink-index'
import { rewriteLinksForRename } from './link-rewrite'
import { relativeFsPath, isSameFsPath, dirOf } from './fs-path'
import { t } from './i18n'
import { noteSaveEnd, noteSaveStart, type SaveOutcome } from './statusbar'

/** 已打开文件夹的目录列表缓存（绝对路径 → 该目录的直接子项）；每个目录首次展开时懒加载 */
const folderChildrenCache = new Map<string, FileEntry[]>()

/** 当前展开的文件夹路径集合（根与任意层级子目录共用；仅内存态，重启后全部折叠） */
const expandedFolders = new Set<string>()

/**
 * 把懒加载缓存递归注入目录树：已展开读过的目录用缓存子项替换占位空数组，
 * 未加载的目录保持空 children（渲染层显示为折叠态）。
 */
function withCachedChildren(entries: FileEntry[]): FileEntry[] {
  return entries.map((entry) => {
    if (!entry.children) return entry
    const cached = folderChildrenCache.get(entry.path)
    return { ...entry, children: withCachedChildren(cached ?? entry.children) }
  })
}

/** 当前已打开且目录树已加载的文件夹（快速切换枚举用；子项含全部已懒加载过的目录） */
export function getFolderTrees(): {
  path: string
  name: string
  children: FileEntry[]
}[] {
  return folderList().flatMap((f) => {
    const children = folderChildrenCache.get(f.path)
    return children ? [{ path: f.path, name: f.name, children: withCachedChildren(children) }] : []
  })
}

/** 轻量浮层提示（复用 .toast 样式，3 秒后自动消失） */
export function showToast(message: string) {
  const el = document.createElement('div')
  el.className = 'toast'
  el.textContent = message
  document.body.appendChild(el)
  setTimeout(() => el.remove(), 3000)
}

/** 记录一条最近打开文件并刷新侧边栏，同时注册到系统最近文档与主进程菜单 */
function pushRecentWithRender(path: string, name: string) {
  pushRecent(path, name)
  native?.recentAdd({ path, name })
  renderFilesSidebar()
}

/**
 * 全量同步「已打开文件」集合给主进程的外部修改监视器（差量增删 watcher）。
 * 在开关标签 / 打开 / 另存为后调用；浏览器环境无 native 自然跳过。
 */
export function syncFileWatchers() {
  const paths = [...new Set(listTabs().flatMap((tb) => (tb.path ? [tb.path] : [])))]
  native?.watchFiles(paths)
}

/**
 * 装配外部修改监视（boot 时调用一次）：
 * 注册标签集合变化钩子（关闭标签后收缩监视集合）并做首次同步。
 * 变化事件的订阅在 external-change.ts（wireFileChanged），此处不碰 UI。
 */
export function initFileWatcherBridge() {
  setOnTabsSetChanged(() => syncFileWatchers())
  syncFileWatchers()
}

/**
 * 识别主进程 readFileCapped 的超限错误并提取大小信息。
 * 桌面壳会把错误包成
 * `Error invoking remote method '…': Error: file too large: 60.0 MB (limit 50 MB)`，
 * 故用非锚定匹配；其他错误返回 null（调用方回落通用「打开失败」）。
 */
export function parseTooLargeError(err: unknown): { size: string; limit: string } | null {
  const message = err instanceof Error ? err.message : String(err)
  const match = /file too large: ([\d.]+) MB \(limit (\d+) MB\)/.exec(message)
  return match ? { size: match[1], limit: match[2] } : null
}

/**
 * 打开文档：
 * - 桌面壳：原生文件选择对话框（自动去重已打开的同路径文件）
 * - 浏览器：降级为 <input type="file">
 */
export async function openDocument() {
  if (native) {
    try {
      const result = await native.openFile()
      if (result) await openFromData(result)
    } catch (err) {
      // 读取失败（权限 / 文件已删除 / 超过 50MB）：提示而不是抛未捕获异常
      console.error('[tmd] 打开文件失败', err)
      const tooLarge = parseTooLargeError(err)
      showToast(tooLarge ? t('files.tooLarge', tooLarge) : t('files.openFailed'))
    }
    return
  }
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = '.md,.markdown,.txt,text/markdown,text/plain'
  input.onchange = () => {
    const file = input.files?.[0]
    if (!file) return
    file.text().then((content) => openFromData({ name: file.name, content }))
  }
  input.click()
}

/**
 * 用读取到的文件数据打开文档：
 * 同路径已打开 → 跳转既有标签；唯一的空白"未命名"标签 → 原地替换；否则新建标签。
 */
export async function openFromData(data: {
  path?: string
  name: string
  content: string
  encoding?: TextEncoding
  bom?: boolean
  lineEnding?: LineEnding
}) {
  // 已打开同一文件 → 跳到那个标签页（集合未变，无需重新同步监视）
  if (data.path) {
    const existing = findByPath(data.path)
    if (existing) {
      await activateTab(existing.id)
      return
    }
    pushRecentWithRender(data.path, data.name)
  }
  // 唯一的"未命名"空白标签页 → 原地替换，避免启动时残留空标签
  // 替换对象：任意"空白新建标签"（无路径、无修改、内容为空、非恢复内容）；
  // 恢复出来的未保存内容带 recovered 标记，不会被打开的文件覆盖
  const only = blankTab()
  if (only) {
    only.path = data.path
    only.name = data.name
    only.markdown = data.content
    only.encoding = data.encoding
    only.bom = data.bom
    only.lineEnding = data.lineEnding
    // 编辑器重建前放行文档目录（本地图片经 asset 协议加载）
    await allowImageDir(data.path ? dirOf(data.path) || null : null)
    await replaceEditor(data.content)
    renderTabs()
    updateTitle()
    // 原地替换不经 activateTab（无激活变化钩子），这里手动补一次高亮同步
    syncActiveFileHighlight()
    syncFileWatchers()
    return
  }
  const tab = newTab(data.name, data.content, data.path, {
    encoding: data.encoding,
    bom: data.bom,
    lineEnding: data.lineEnding,
  })
  await activateTab(tab.id)
  syncFileWatchers()
}

/**
 * 保存操作串行化：手动保存（Cmd+S）与定时自动保存可能在同一时刻触发，
 * 并发写同一文件时两次 writeFile 的完成顺序不可控——后发起的先落盘时，
 * 磁盘反而退回旧内容，而内存与 tab.markdown 都是新内容、脏标记又被清掉，
 * 用户完全无从察觉。入队串行执行，保证后一次写入的一定是更新的内容。
 */
let saveQueue: Promise<void> = Promise.resolve()

/**
 * 保存当前标签页：
 * - 已关联磁盘文件 → 直接写回；未关联 → 弹"另存为"
 * - 浏览器降级为下载 .md 文件
 *
 * 目标标签与内容在调用时刻捕获（"保存我按下的那一刻"），写盘动作入队串行执行；
 * 基准（tab.markdown）只在写盘成功后推进——若在捕获时就推进，写盘失败 / 另存
 * 取消后基准已前移，用户撤销回原内容会被 syncDirtyWith 清脏（磁盘还是旧内容），
 * 关闭确认与自动保存随之失效。写盘失败保留脏标记并提示，绝不静默当作成功。
 */
export function saveDocument(saveAs = false): Promise<void> {
  const tab = activeTab()
  if (!tab) return Promise.resolve()
  // 先冲刷挂起中的低优序列化：其回调会把恢复副本写回，若排在写盘成功
  // clearDoc 之后执行，已保存的文档会以「恢复副本」复活（下次启动多出
  // 一个与磁盘相同的 recovered 标签）。冲刷后捕获的内容即最新，写盘成功
  // 清副本时不再有悬挂回调
  flushMarkdownSync()
  const markdown = currentMarkdown()
  saveQueue = saveQueue
    .then(() => doSaveDocument(tab, markdown, saveAs))
    .catch((err) => {
      console.error('[tmd] 保存流程异常', err)
      showToast(t('files.saveFailed'))
    })
  return saveQueue
}

/** 从标签提取编码/换行元信息；新文档或恢复副本没有原始元信息，交给主进程默认 UTF-8/LF */
function tabFileMeta(tab: DocTab): TextFileMeta | undefined {
  if (!tab.encoding) return undefined
  return { encoding: tab.encoding, bom: tab.bom ?? false, lineEnding: tab.lineEnding ?? 'lf' }
}

/**
 * 实际写盘（由 saveDocument 串行调用）：成功后推进基准并按需清脏，失败保留脏标记。
 * 整个流程向底部状态栏报一次保存状态（成功 / 失败 / 取消另存为；抛异常按失败计）
 */
async function doSaveDocument(tab: DocTab, markdown: string, saveAs: boolean) {
  // 捕获到执行之间标签可能已被用户"放弃修改"关闭：明确放弃的内容不得再写盘
  if (!isTabOpen(tab)) return
  let outcome: SaveOutcome = 'failed'
  noteSaveStart(tab.id)
  try {
    outcome = await writeDocument(tab, markdown, saveAs)
  } finally {
    noteSaveEnd(tab.id, outcome)
  }
}

/** 写盘主体（doSaveDocument 包一层状态栏提示后调用），返回这次流程的结果 */
async function writeDocument(tab: DocTab, markdown: string, saveAs: boolean): Promise<SaveOutcome> {
  if (native) {
    try {
      const meta = tabFileMeta(tab)
      if (tab.path && !saveAs) {
        if (meta) await native.saveFile(tab.path, markdown, meta)
        else await native.saveFile(tab.path, markdown)
      } else {
        // 传当前标签名作对话框默认名：txt 标签另存为时保留原扩展名
        const result = meta
          ? await native.saveFileAs(markdown, tab.name, meta)
          : await native.saveFileAs(markdown, tab.name)
        if (!result) return 'cancelled'
        tab.path = result.path
        tab.name = result.name
        // 另存到新位置后图片基准目录随之变化：先放行新目录再刷新标题/图片显示
        await allowImageDir(dirOf(result.path) || null)
        pushRecentWithRender(result.path, result.name)
      }
    } catch (err) {
      // 磁盘满 / 权限拒绝 / 路径失效：保留脏标记（关闭时仍会确认），并明确告知用户
      console.error('[tmd] 保存失败', err)
      showToast(t('files.saveFailed'))
      return 'failed'
    }
    // 另存为会改变标签关联路径：按新集合重同步外部修改监视
    syncFileWatchers()
    // 写盘可能增删 wikilink：内容含 [[ 时调度防抖重扫（无双链文档零开销）
    wikiIndexOnSave(markdown)
  } else {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = tab.name
    a.click()
    // 同步 revoke 会掐断部分浏览器刚开始的下载：推迟到下一次宏任务（与 export.ts 同口径）
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }
  // 落盘期间内容可能又变了（捕获后继续输入），须与磁盘内容比对后才清脏——
  // 一致才清，不一致保持置脏（等待下一次自动保存 / 手动保存）
  if (activeTab() === tab) {
    tab.markdown = markdown
    syncDirtyWith(currentMarkdown())
  } else {
    // 已切走的标签：tab.markdown 是切走时的内容暂存（重新激活时加载），不能覆盖；
    // 只按暂存内容与落盘内容比对重算脏标记。基准推进留给重新激活后的下一次保存
    tab.dirty = normalizeForDirtyCompare(tab.markdown) !== normalizeForDirtyCompare(markdown)
  }
  // 另存为会改标签名：脏标记未变时 syncDirtyWith 会早退，这里无条件重绘
  renderTabs()
  // 已无未保存内容时清除恢复副本，避免下次启动"复活"已保存的旧文档
  if (!hasDirty()) clearDoc()
  updateTitle()
  return 'saved'
}

/** 打开文件夹：追加到工作区列表并展开（同路径去重），第一层列表缓存到内存（仅桌面壳） */
export async function openFolder() {
  if (!native) return
  const dir = await native.openFolder()
  if (!dir) return
  const tree = await native.readDir(dir)
  if (!tree) return
  // 工作区根递归放行：文档引用 ../images 等根内兄弟目录图片也可显示
  await allowImageDir(tree.path)
  pushFolder(tree.path, tree.name)
  folderChildrenCache.set(tree.path, tree.children)
  expandedFolders.add(tree.path)
  // 工作区根变化：双链索引按新根集合重扫
  invalidateWikiIndex(true)
  renderFilesSidebar()
}

/** 展开/收起目录：根或任意层级子目录首次展开时懒加载该层列表，失败提示而不是抛异常 */
async function toggleFolder(path: string) {
  if (expandedFolders.has(path)) {
    expandedFolders.delete(path)
    renderFilesSidebar()
    return
  }
  if (!folderChildrenCache.has(path)) {
    if (!native) return
    try {
      const tree = await native.readDir(path)
      if (!tree) throw new Error('readDir returned null')
      folderChildrenCache.set(path, tree.children)
    } catch {
      showToast(t('files.folderOpenFailed'))
      return
    }
  }
  expandedFolders.add(path)
  renderFilesSidebar()
}

/**
 * 重载已展开的目录列表（切换界面语言后调用）。
 *
 * 每个展开过的目录（根与各层级子目录）都在缓存中持有一份直接子项，主进程按
 * 界面语言排序（中文文件名走当地排序规则），切语言后需逐个重读该层；未展开
 * 的目录本就在首次展开时才读取，无需处理。单个目录读取失败时保留旧缓存。
 */
export async function reloadFolderTrees() {
  if (!native) return
  let reloaded = false
  for (const path of [...expandedFolders]) {
    if (!folderChildrenCache.has(path)) continue
    try {
      const tree = await native.readDir(path)
      if (!tree) continue
      folderChildrenCache.set(path, tree.children)
      reloaded = true
    } catch {
      /* 读盘失败：保留旧缓存，下次展开/重启再刷新 */
    }
  }
  if (reloaded) renderFilesSidebar()
}

/** 按绝对路径打开文件（文件树 / 最近列表 / 系统最近菜单点击时）；
 *  文件已被移动或删除、或超过读取上限时提示而不是抛未捕获异常（最近条目天然可能失效） */
export async function openPath(path: string) {
  if (!native) return
  try {
    const result = await native.readFile(path)
    await openFromData(result)
  } catch (err) {
    const tooLarge = parseTooLargeError(err)
    showToast(tooLarge ? t('files.tooLarge', tooLarge) : t('files.openFailed'))
  }
}

/** 清空最近文件：本地列表 + 系统最近文档/主进程菜单 + 侧边栏刷新 */
export function clearRecentDocuments() {
  clearRecent()
  native?.recentClear()
  renderFilesSidebar()
}

/** 移除单条最近文件：本地列表 + 同步主进程菜单与系统最近文档 */
export function removeRecentDocument(path: string) {
  removeRecent(path)
  native?.recentRemove(path)
  renderFilesSidebar()
}

/** 移除单个已打开文件夹：仅从侧边栏列表移除并清缓存，不删除磁盘文件 */
export function removeFolderEntry(path: string) {
  removeFolder(path)
  invalidateWikiIndex(true)
  // 懒加载后根下各层子目录也持有缓存键，一并清除，避免重新打开同根时注入旧数据
  for (const key of [...folderChildrenCache.keys()]) {
    if (key === path || key.startsWith(path + '/') || key.startsWith(path + '\\'))
      folderChildrenCache.delete(key)
  }
  for (const key of [...expandedFolders]) {
    if (key === path || key.startsWith(path + '/') || key.startsWith(path + '\\'))
      expandedFolders.delete(key)
  }
  renderFilesSidebar()
}

/** 清空全部已打开文件夹：仅清空侧边栏列表与缓存，不删除磁盘文件 */
export function clearFolderEntries() {
  clearFolders()
  invalidateWikiIndex(true)
  folderChildrenCache.clear()
  expandedFolders.clear()
  renderFilesSidebar()
}

// ---------- 侧边栏文件管理（新建 / 重命名 / 在系统中显示；桌面端专属） ----------

/**
 * 重读 targetPath 自身及其祖先中已缓存的目录并重渲染。
 * 新建 / 重命名只改变所在目录的直接列表，因此无需重读整棵树；
 * 祖先目录（含工作区根）缓存了该层条目，也需一并刷新。
 */
async function refreshTreeRootContaining(targetPath: string) {
  if (native) {
    const isSelfOrAncestor = (dir: string) =>
      targetPath === dir || targetPath.startsWith(dir + '/') || targetPath.startsWith(dir + '\\')
    for (const dir of [...folderChildrenCache.keys()].filter(isSelfOrAncestor)) {
      try {
        const tree = await native.readDir(dir)
        if (tree) folderChildrenCache.set(dir, tree.children)
      } catch {
        /* 目录读取失败：保留旧缓存 */
      }
    }
  }
  renderFilesSidebar()
}

/** 在 dir 下新建文件（自动补 .md）或文件夹：成功后刷新树，文件直接打开 */
export async function createEntryIn(dir: string, kind: 'file' | 'dir', name: string) {
  if (!native) return
  try {
    const result =
      kind === 'file' ? await native.createFile(dir, name) : await native.createDir(dir, name)
    if (kind === 'file') invalidateWikiIndex(true)
    await refreshTreeRootContaining(dir)
    if (kind === 'file') await openPath(result.path)
  } catch (err) {
    console.error('[tmd] 新建失败', err)
    showToast(t('files.createFailed'))
  }
}

/** 重命名（同目录内）：同步打开标签的关联路径与名称，避免后续写回旧路径 */
export async function renameEntry(path: string, newName: string) {
  if (!native) return
  try {
    // 改名前捕获双链索引快照：引用重写依据「改名前解析指向旧路径」的链接
    const preScan = await getWikiLinks().catch(() => null)
    const result = await native.renamePath(path, newName)
    // 路径变化使索引失效：立即重扫
    invalidateWikiIndex(true)
    // 目录改名后旧路径下各层的懒加载缓存与展开态全部失效：移除旧子树，
    // 新目录以未加载态出现，用户重新展开即可（文件路径不会命中目录缓存键）
    for (const key of [...folderChildrenCache.keys()]) {
      if (key === path || key.startsWith(path + '/') || key.startsWith(path + '\\'))
        folderChildrenCache.delete(key)
    }
    for (const key of [...expandedFolders]) {
      if (key === path || key.startsWith(path + '/') || key.startsWith(path + '\\'))
        expandedFolders.delete(key)
    }
    const tab = findByPath(path)
    if (tab) {
      tab.path = result.path
      tab.name = result.name
      renderTabs()
      syncFileWatchers()
    }
    await refreshTreeRootContaining(result.path)
    // 自动重写全工作区引用（Obsidian 式行为）：toast 汇总更新文件数
    if (preScan) {
      const updated = await rewriteLinksForRename({
        oldPath: path,
        newPath: result.path,
        preScan,
      })
      if (updated > 0) showToast(t('wikilink.rewritten', { count: updated }))
    }
  } catch (err) {
    console.error('[tmd] 重命名失败', err)
    showToast(t('files.renameFailed'))
  }
}

/** 行右键菜单单实例（点击任意处关闭） */
let folderMenu: HTMLElement | null = null

function hideFolderMenu() {
  folderMenu?.remove()
  folderMenu = null
}

/** 关闭文件树右键菜单（Esc 统一收口等调用） */
export function closeFolderMenu(): void {
  hideFolderMenu()
}

/** 右键「关旧菜单」监听只注册一次（showFolderMenu 每次开菜单都会触发） */
let folderMenuCloserWired = false

function ensureFolderMenuCloser() {
  if (folderMenuCloserWired) return
  folderMenuCloserWired = true
  // 右键不产生 click，仅靠一次性 click 关外会残留：菜单开着时在别处右键先关掉。
  // 命中树行时行处理器会原地重开（先于本监听冒泡到 document），不当作「别处」
  document.addEventListener('contextmenu', (e) => {
    if (!folderMenu) return
    const target = e.target as HTMLElement
    if (target.closest('.file-context-menu') || target.closest('.tree-file, .tree-folder')) return
    hideFolderMenu()
  })
}

/** 新建右键菜单容器与「追加项」工厂（文件树行 / 最近文件行共用）：
 *  菜单项点击后先关菜单再执行动作，避免回调重渲染把菜单留在屏上 */
function buildMenu() {
  const menu = document.createElement('div')
  menu.className = 'more-menu file-context-menu'
  const add = (label: string, fn: () => void) => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'menu-item'
    item.textContent = label
    item.addEventListener('click', () => {
      hideFolderMenu()
      fn()
    })
    menu.appendChild(item)
  }
  /** 分组分隔线：菜单为空或上一条已是分隔线时不重复插入 */
  const sep = () => {
    const last = menu.lastElementChild
    if (!last || last.classList.contains('menu-sep')) return
    const line = document.createElement('div')
    line.className = 'menu-sep'
    menu.appendChild(line)
  }
  return { menu, add, sep }
}

/** 挂载菜单并按光标位置钳位到视口内（两种行右键菜单共用） */
function mountMenu(menu: HTMLElement, x: number, y: number) {
  document.body.appendChild(menu)
  // 视口钳制：先挂载量尺寸再定位，避免超出右/下边缘
  const rect = menu.getBoundingClientRect()
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 8))}px`
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 8))}px`
  folderMenu = menu
  // 右键本身不产生 click；等当前事件循环结束再挂一次性关闭监听
  setTimeout(() => document.addEventListener('click', hideFolderMenu, { once: true }), 0)
}

/**
 * 「移到回收站」菜单动作：确认对话框（文件夹带「及其全部内容」提示）→
 * native.deletePath（shell.trashItem，可在回收站恢复）→ 成功后立即刷新
 * （删除的是挂载根本身则直接卸载该根；否则重读所在目录层，dirwatcher 的
 * 防抖推送随后到达时列表已一致，不会重复重渲染）。被删除文件若正打开在
 * 标签页中，「已从磁盘移除、编辑器内容保留」提示条由外部修改监视
 * （filewatcher unlink）的既有流程处理，此处不额外关标签。
 */
async function deleteEntryToTrash(path: string, name: string, isDir: boolean) {
  if (!native) return
  const confirmKey = isDir ? 'files.trashConfirmFolder' : 'files.trashConfirmFile'
  if (!window.confirm(t(confirmKey, { name }))) return
  let ok = false
  try {
    ok = await native.deletePath(path)
  } catch {
    /* 入参非法等 reject：走下方统一提示 */
  }
  if (!ok) {
    showToast(t('files.trashFailed'))
    return
  }
  if (folderList().some((root) => isSameFsPath(root.path, path))) {
    removeFolderEntry(path)
    return
  }
  await refreshTreeRootContaining(path)
}

/** 文件树行右键菜单，按类别分组（分隔线）：
 *  新建 / 重命名（改结构）｜在系统中显示 / 复制路径（只读）｜
 *  从列表中移除（仅挂载根，只取消挂载）｜移到回收站（破坏性操作，独立末组） */
function showFolderMenu(target: FolderMenuTarget) {
  hideFolderMenu()
  ensureFolderMenuCloser()
  const isDir = target.entry.children != null
  const subVisible = !!target.subContainer && !target.subContainer.hidden
  const { menu, add, sep } = buildMenu()
  if (isDir && subVisible) {
    const createIn = target.subContainer as HTMLElement
    add(t('files.newFile'), () => {
      beginInlineCreate(
        createIn,
        target.depth + 1,
        (name) => void createEntryIn(target.entry.path, 'file', name),
      )
    })
    add(t('files.newFolder'), () => {
      beginInlineCreate(
        createIn,
        target.depth + 1,
        (name) => void createEntryIn(target.entry.path, 'dir', name),
      )
    })
  }
  add(t('files.rename'), () => {
    const ok = beginRename(
      target.treeContainer,
      target.entry.path,
      (name) => void renameEntry(target.entry.path, name),
    )
    if (!ok) showToast(t('files.renameFailed'))
  })
  sep()
  add(t('files.reveal'), () => void native?.revealInFolder(target.entry.path))
  addPathItems(add, target.entry.path)
  if (target.depth === 0) {
    sep()
    add(t('files.removeFolder'), () => removeFolderEntry(target.entry.path))
  }
  sep()
  add(t('files.trash'), () => void deleteEntryToTrash(target.entry.path, target.entry.name, isDir))
  mountMenu(menu, target.x, target.y)
}

/** 最近文件行右键菜单，按类别分组（分隔线）：
 *  在系统中显示 / 复制路径（只读）｜从最近文件中移除（列表管理）｜移到回收站
 *  （最近条目无重命名/新建语义） */
function showRecentMenu(path: string, x: number, y: number) {
  hideFolderMenu()
  ensureFolderMenuCloser()
  const { menu, add, sep } = buildMenu()
  add(t('files.reveal'), () => void native?.revealInFolder(path))
  addPathItems(add, path)
  sep()
  add(t('files.removeRecent'), () => removeRecentDocument(path))
  sep()
  add(t('files.trash'), () => void deleteEntryToTrash(path, baseName(path), false))
  mountMenu(menu, x, y)
}

/**
 * 同步侧边栏「当前打开文件」高亮：树行与最近行中路径与激活标签一致的加
 * `.tree-file-active`（与文件夹同款强调色）。路径比较走 isSameFsPath
 * （Windows 忽略大小写、分隔符归一），避免同一文件因写法差异漏高亮。
 * 未保存的新文档没有 path，全部行自然不高亮。
 */
function syncActiveFileHighlight() {
  const path = activeTab()?.path
  for (const id of ['folder-tree', 'recent-list'] as const) {
    const container = document.getElementById(id)
    if (!container) continue
    for (const row of container.querySelectorAll<HTMLElement>('.tree-file')) {
      row.classList.toggle('tree-file-active', !!path && isSameFsPath(row.title, path))
    }
  }
}

/** 装配当前文件高亮（boot 调用一次）：标签激活时同步 + 启动先扫一遍 */
export function initActiveFileHighlight() {
  setOnActiveTabChanged(() => syncActiveFileHighlight())
  syncActiveFileHighlight()
}

// ---------- 外部目录变化：自动刷新文件树 ----------

/** 已加载目录集合全量同步给主进程（目录监视差量挂/卸 fs.watch） */
function syncDirWatchers() {
  native?.watchDirs([...folderChildrenCache.keys()])
}

/** 目录列表是否与缓存一致：只比子项路径与顺序（readDir 已按界面语言排序）。
 *  文件内容保存也会触发目录事件（Windows），列表未变时据此跳过刷新 */
function listingEqual(prev: FileEntry[] | undefined, next: FileEntry[] | undefined): boolean {
  if (!prev || !next) return prev === next
  if (prev.length !== next.length) return false
  return prev.every((entry, i) => entry.path === next[i].path)
}

/** 失效目录自身与全部后代缓存（目录被改名 / 移动时后代路径整体失效） */
function invalidateDirCache(dir: string) {
  for (const key of [...folderChildrenCache.keys()]) {
    if (isSameFsPath(key, dir) || relativeFsPath(dir, key) !== null) {
      folderChildrenCache.delete(key)
    }
  }
}

/** 重读所有展开中、但缓存已被失效的目录（多层同时变化时一次补齐；折叠目录
 *  保持未加载态，等用户展开时自然重读） */
async function reloadMissingExpandedDirs() {
  if (!native) return
  for (const expanded of [...expandedFolders]) {
    if (folderChildrenCache.has(expanded)) continue
    try {
      const tree = await native.readDir(expanded)
      if (tree) folderChildrenCache.set(expanded, tree.children)
    } catch {
      /* 目录已不存在等：保留展开态，对应行会随父目录重读消失 */
    }
  }
}

/** 清理失效的展开态：父目录缓存已重读且不再包含该子目录时移除
 *  （外部改名 / 删除后旧路径的展开标记不再有意义） */
function pruneExpandedPaths() {
  for (const key of [...expandedFolders]) {
    const siblings = folderChildrenCache.get(dirOf(key))
    if (siblings && !siblings.some((entry) => isSameFsPath(entry.path, key))) {
      expandedFolders.delete(key)
    }
  }
}

/** 外部目录变化刷新队列：一次操作常派发多个事件，串行执行避免并发读盘交错 */
let dirRefreshQueue: Promise<void> = Promise.resolve()

/**
 * 外部目录变化：重读该目录并与缓存比对（内容保存触发的目录事件在列表未变时
 * 直接忽略）→ 变了才失效该目录与后代缓存 → 重读展开中的目录 → 重渲染。
 * @param dir 发生变化的目录绝对路径（主进程 dirwatcher 推送）
 */
function handleDirsChanged(dir: string) {
  dirRefreshQueue = dirRefreshQueue
    .then(async () => {
      if (!native) return
      const tree = await native.readDir(dir).catch(() => null)
      if (listingEqual(folderChildrenCache.get(dir), tree?.children)) return
      invalidateDirCache(dir)
      if (tree) folderChildrenCache.set(dir, tree.children)
      await reloadMissingExpandedDirs()
      pruneExpandedPaths()
      renderFilesSidebar()
    })
    .catch((err) => console.error('[tmd] 目录刷新失败', err))
}

/** 装配侧边栏目录监视（boot 调用一次）：外部增删 / 改名后自动刷新文件树 */
export function initDirWatcherBridge() {
  native?.onDirsChanged((dir) => {
    if (typeof dir === 'string' && dir) handleDirsChanged(dir)
  })
  syncDirWatchers()
}

/** 渲染文件树侧边栏（最近列表 + 文件夹树） */
export function renderFilesSidebar() {
  const recent = recentList()
  // 「清空」按钮仅在最近列表非空时显示
  const clearBtn = document.getElementById('clear-recent-btn')
  if (clearBtn) clearBtn.hidden = recent.length === 0
  const recentEl = document.getElementById('recent-list')
  if (recentEl)
    renderRecent(
      recentEl,
      recent,
      (p) => void openPath(p),
      (p) => removeRecentDocument(p),
      native ? showRecentMenu : undefined,
    )
  const treeEl = document.getElementById('folder-tree')
  if (treeEl) {
    const folders = folderList().map((f) => {
      const cached = folderChildrenCache.get(f.path)
      return {
        ...f,
        expanded: expandedFolders.has(f.path),
        // 注入各层已懒加载的子项；未加载的根（重启恢复折叠态）为 undefined
        children: cached ? withCachedChildren(cached) : undefined,
      }
    })
    // 文件夹「清空」按钮仅在列表非空时显示
    const clearFolderBtn = document.getElementById('clear-folder-btn')
    if (clearFolderBtn) clearFolderBtn.hidden = folders.length === 0
    renderFolders(
      treeEl,
      folders,
      (p) => void openPath(p),
      (p) => void toggleFolder(p),
      (p) => removeFolderEntry(p),
      native
        ? {
            onCreate: (dir, kind, name) => void createEntryIn(dir, kind, name),
            onRename: (p, name) => void renameEntry(p, name),
            onReveal: (p) => void native?.revealInFolder(p),
            onMenu: (target) => showFolderMenu(target),
          }
        : undefined,
      expandedFolders,
    )
  }
  // 重渲染会重建行元素，高亮需按当前激活标签重新打标
  syncActiveFileHighlight()
  // 已加载目录集合可能变化（展开/收起/新建/重命名），同步目录监视
  syncDirWatchers()
}

// ---------- 右键菜单的删除 / 复制路径（文件树 / 最近列表共用） ----------

/** 取路径末段作为展示名（树行有 entry.name，最近列表只有路径） */
function baseName(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return i >= 0 ? path.slice(i + 1) : path
}

/** 计算条目相对其所在挂载根的路径；不在任何根下返回 null（菜单里不出现「复制相对路径」）。
 *  多根场景取前缀最长（相对段最短）的那个根；导出给标签页右键菜单复用 */
export function relativeToMountedRoot(path: string): string | null {
  let best: string | null = null
  for (const root of folderList()) {
    const rel = relativeFsPath(root.path, path)
    if (rel !== null && (best === null || rel.length < best.length)) best = rel
  }
  return best
}

/**
 * 剪贴板写入：优先 async Clipboard API，不可用（权限拒绝 / 降级环境）时
 * 回落隐藏 textarea + execCommand。成功返回 true，调用方据此提示。
 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      /* 保持 false */
    }
    ta.remove()
    return ok
  }
}

/** 复制路径并 toast 反馈（文件树 / 最近列表 / 标签页右键菜单共用） */
export function copyPathWithToast(value: string): void {
  void copyTextToClipboard(value).then((ok) => {
    if (ok) showToast(t('files.copied'))
  })
}

/** 向菜单追加「复制相对路径 / 复制绝对路径」两项（相对路径不可算时只加绝对路径） */
function addPathItems(add: (label: string, fn: () => void) => void, path: string) {
  const relative = relativeToMountedRoot(path)
  if (relative !== null) {
    add(t('files.copyRelativePath'), () => copyPathWithToast(relative))
  }
  add(t('files.copyAbsolutePath'), () => copyPathWithToast(path))
}
