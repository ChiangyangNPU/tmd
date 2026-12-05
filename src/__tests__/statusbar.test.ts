/**
 * 底部状态栏：文案与段序号的纯函数，以及保存状态提示的状态机（DOM 打桩）。
 *
 * statusbar 不依赖 tabs / editor-core（editor-core 反向依赖它），可直接加载。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setLocale } from '../i18n'
import type { DocTab } from '../tabs'
import { setStatusBarVisible } from '../store'
import {
  blockOrdinal,
  estimateReadingMinutes,
  formatCursorPos,
  formatFileMeta,
  formatSaveState,
  initStatusBar,
  noteSaveEnd,
  noteSaveStart,
  refreshStatusBar,
  saveStateClass,
  setCursorPosition,
  updateReadingTime,
  type BlockNode,
} from '../statusbar'

// ---------------------------------------------------------------------------
// 段序号用的最小节点形状（类型名 + 子节点）
// ---------------------------------------------------------------------------

function node(name: string, ...children: BlockNode[]): BlockNode {
  return {
    type: { name },
    childCount: children.length,
    child: (i) => children[i],
  }
}
const p = () => node('paragraph')
const item = (...children: BlockNode[]) => node('list_item', ...children)
const ul = (...children: BlockNode[]) => node('bullet_list', ...children)

// ---------------------------------------------------------------------------
// DOM 桩：按 id 取元素，记录 textContent / hidden / className
// ---------------------------------------------------------------------------

interface FakeEl {
  textContent: string
  hidden: boolean
  className: string
}

const STATUS_IDS = ['word-count', 'reading-time', 'status-pos', 'status-meta', 'status-save']

function makeTab(dirty: boolean): DocTab {
  return { id: 'tab-1', name: 'a.md', markdown: '', dirty }
}

let els: Map<string, FakeEl>
let toggleClass: ReturnType<typeof vi.fn>
let tab: DocTab | undefined

beforeEach(() => {
  // 内存版 localStorage：全局桩不记忆写入，而「显示开关」用例要验证读写往返
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  })
  setLocale('zh-CN')
  els = new Map(STATUS_IDS.map((id) => [id, { textContent: '', hidden: false, className: '' }]))
  toggleClass = vi.fn()
  tab = makeTab(true)
  vi.stubGlobal('document', {
    getElementById: (id: string) => els.get(id) ?? null,
    documentElement: { classList: { toggle: toggleClass } },
  })
  initStatusBar(
    () => tab,
    () => {},
  )
})

afterEach(() => {
  vi.useRealTimers()
})

function text(id: string): string {
  return els.get(id)?.textContent ?? ''
}
function hidden(id: string): boolean | undefined {
  return els.get(id)?.hidden
}

// ---------------------------------------------------------------------------

describe('estimateReadingMinutes（阅读时间估算）', () => {
  it('空文本与不足 1 分钟的短文：0 与 1（向上取整）', () => {
    expect(estimateReadingMinutes('')).toBe(0)
    expect(estimateReadingMinutes('你好')).toBe(1)
  })

  it('中日韩文字按 400 字 / 分钟、拉丁词按 220 词 / 分钟，分别折算后相加', () => {
    expect(estimateReadingMinutes('字'.repeat(400))).toBe(1)
    expect(estimateReadingMinutes('字'.repeat(401))).toBe(2)
    expect(estimateReadingMinutes('word '.repeat(220))).toBe(1)
    expect(estimateReadingMinutes('word '.repeat(221))).toBe(2)
    // 200 字 = 0.5 分钟，110 词 = 0.5 分钟 → 合计 1 分钟
    expect(estimateReadingMinutes('字'.repeat(200) + ' word'.repeat(110))).toBe(1)
  })

  it('标点与空白不计入', () => {
    expect(estimateReadingMinutes('，。！？ \n\t'.repeat(1000))).toBe(0)
  })
})

describe('formatFileMeta（编码与换行）', () => {
  it('无元信息的新文档按保存口径显示 UTF-8 / LF', () => {
    expect(formatFileMeta({})).toBe('UTF-8 · LF')
  })

  it('带 BOM 与 CRLF 原样标注', () => {
    expect(formatFileMeta({ encoding: 'utf-16le', bom: true, lineEnding: 'crlf' })).toBe(
      'UTF-16LE BOM · CRLF',
    )
    expect(formatFileMeta({ encoding: 'gbk', lineEnding: 'lf' })).toBe('GBK · LF')
  })
})

describe('formatCursorPos（光标位置文案）', () => {
  it('无位置为空串', () => {
    expect(formatCursorPos(null)).toBe('')
  })

  it('所见即所得按段 / 字，源码按行 / 列', () => {
    expect(formatCursorPos({ kind: 'block', n: 3, col: 5 })).toBe('第 3 段，第 5 字')
    expect(formatCursorPos({ kind: 'line', line: 12, col: 4 })).toBe('第 12 行，第 4 列')
  })

  it('跟随界面语言', () => {
    setLocale('en')
    expect(formatCursorPos({ kind: 'block', n: 3, col: 5 })).toBe('Paragraph 3, char 5')
    expect(formatCursorPos({ kind: 'line', line: 12, col: 4 })).toBe('Line 12, col 4')
  })
})

describe('blockOrdinal（所见即所得「第 n 段」）', () => {
  // 下标路径 = ProseMirror 的 $head.index(0..depth-1)：从根逐层到光标所在文本块
  it('顶层块各计 1', () => {
    const doc = node('doc', node('heading'), p(), p())
    expect(blockOrdinal(doc, [0])).toBe(1)
    expect(blockOrdinal(doc, [2])).toBe(3)
  })

  it('列表按列表项逐个计，嵌套列表同理', () => {
    const doc = node(
      'doc',
      node('heading'),
      p(),
      ul(item(p()), item(p(), ul(item(p()), item(p()))), item(p())),
      p(),
    )
    expect(blockOrdinal(doc, [2, 0])).toBe(3) // 第一项
    expect(blockOrdinal(doc, [2, 1])).toBe(4) // 第二项（其内含嵌套列表）
    expect(blockOrdinal(doc, [2, 1, 1, 0])).toBe(5) // 嵌套第一项
    expect(blockOrdinal(doc, [2, 1, 1, 1])).toBe(6) // 嵌套第二项
    expect(blockOrdinal(doc, [2, 2])).toBe(7) // 第三项
    expect(blockOrdinal(doc, [3])).toBe(8) // 列表之后的段落：列表整体占 5 段
  })

  it('有序列表与无序列表同口径', () => {
    const doc = node('doc', node('ordered_list', item(p()), item(p())), p())
    expect(blockOrdinal(doc, [1])).toBe(3)
  })

  it('引用、表格等其他容器整体算 1', () => {
    const doc = node(
      'doc',
      node('blockquote', p(), p()),
      node('table', node('row', node('cell', p()))),
      p(),
    )
    expect(blockOrdinal(doc, [0, 1])).toBe(1)
    expect(blockOrdinal(doc, [1, 0, 0, 0])).toBe(2)
    expect(blockOrdinal(doc, [2])).toBe(3)
  })

  it('顶层间隙按其后一块计；文档末尾的间隙落在末块', () => {
    const doc = node('doc', p(), ul(item(p()), item(p())))
    expect(blockOrdinal(doc, [0])).toBe(1)
    expect(blockOrdinal(doc, [1])).toBe(2)
    expect(blockOrdinal(doc, [2])).toBe(3)
    expect(blockOrdinal(p(), [])).toBe(1)
  })
})

describe('formatSaveState / saveStateClass（保存状态文案与样式类）', () => {
  it('优先级：保存中 > 失败 > 未保存 > 已保存', () => {
    const all = { saving: true, failed: true }
    expect(formatSaveState(true, all)).toBe('保存中…')
    expect(saveStateClass(true, all)).toBe('is-saving')
    expect(formatSaveState(true, { saving: false, failed: true })).toBe('保存失败')
    expect(saveStateClass(true, { saving: false, failed: true })).toBe('is-failed')
    expect(formatSaveState(true, { saving: false, failed: false })).toBe('未保存')
    expect(saveStateClass(true, { saving: false, failed: false })).toBe('is-dirty')
  })

  it('干净文档：本会话保存过带时刻，刚打开的只显示「已保存」', () => {
    expect(formatSaveState(false, { saving: false, failed: false })).toBe('已保存')
    const d = new Date(2026, 11, 6, 9, 5)
    expect(formatSaveState(false, { saving: false, failed: false, savedAt: d.getTime() })).toBe(
      '已保存 09:05',
    )
    expect(saveStateClass(false, { saving: false, failed: false })).toBe('is-saved')
  })

  it('从未落盘的新文档（标签无路径）：内容与基准一致也不算已保存', () => {
    const clean = { saving: false, failed: false }
    expect(formatSaveState(false, clean, false)).toBe('未保存到文件')
    expect(saveStateClass(false, clean, false)).toBe('is-untitled')
    // 有改动时仍按「未保存」提示：脏标记优先于是否落过盘
    expect(formatSaveState(true, clean, false)).toBe('未保存')
    expect(saveStateClass(true, clean, false)).toBe('is-dirty')
  })
})

describe('状态栏 DOM 写入', () => {
  it('首绘：元信息与保存状态取自注入的标签', () => {
    expect(text('status-meta')).toBe('UTF-8 · LF')
    expect(text('status-save')).toBe('未保存')
    expect(els.get('status-save')?.className).toBe('status-item status-save is-dirty')
    expect(hidden('status-pos')).toBe(true)
  })

  it('切换标签后随订阅回调重绘；无标签时保存状态整格隐藏', () => {
    tab = {
      ...makeTab(false),
      path: '/tmp/a.md',
      encoding: 'utf-16le',
      bom: true,
      lineEnding: 'crlf',
    }
    refreshStatusBar()
    expect(text('status-meta')).toBe('UTF-16LE BOM · CRLF')
    expect(text('status-save')).toBe('已保存')
    // 没有路径的新标签：内容与基准一致，但磁盘上没有它
    tab = makeTab(false)
    refreshStatusBar()
    expect(text('status-save')).toBe('未保存到文件')
    expect(els.get('status-save')?.className).toBe('status-item status-save is-untitled')
    tab = undefined
    refreshStatusBar()
    expect(hidden('status-meta')).toBe(true)
    expect(hidden('status-save')).toBe(true)
  })

  it('阅读时间：空文档隐藏，有内容即显示约 N 分钟（向上取整）', () => {
    updateReadingTime('')
    expect(hidden('reading-time')).toBe(true)
    updateReadingTime('你好')
    expect(text('reading-time')).toBe('约 1 分钟')
    expect(hidden('reading-time')).toBe(false)
    updateReadingTime('字'.repeat(900))
    expect(text('reading-time')).toBe('约 3 分钟')
  })

  it('光标位置：推送即写入，null 隐藏', () => {
    setCursorPosition({ kind: 'block', n: 4, col: 2 })
    expect(text('status-pos')).toBe('第 4 段，第 2 字')
    setCursorPosition({ kind: 'line', line: 7, col: 1 })
    expect(text('status-pos')).toBe('第 7 行，第 1 列')
    setCursorPosition(null)
    expect(hidden('status-pos')).toBe(true)
  })
})

describe('保存状态提示的状态机', () => {
  it('「保存中…」延迟 300ms 才显示：毫秒级写盘不闪三连跳', () => {
    vi.useFakeTimers()
    noteSaveStart('tab-1')
    expect(text('status-save')).toBe('未保存')
    vi.advanceTimersByTime(299)
    expect(text('status-save')).toBe('未保存')
    vi.advanceTimersByTime(1)
    expect(text('status-save')).toBe('保存中…')
    expect(els.get('status-save')?.className).toBe('status-item status-save is-saving')
    // 保存完成前仍在输入 → 文档仍脏
    noteSaveEnd('tab-1', 'saved')
    expect(text('status-save')).toBe('未保存')
  })

  it('保存成功：文档变干净后显示「已保存 时刻」', () => {
    noteSaveStart('tab-1')
    // 另存为 / 保存后标签带上路径
    tab = { ...makeTab(false), path: '/tmp/a.md' }
    noteSaveEnd('tab-1', 'saved')
    const d = new Date()
    const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    expect(text('status-save')).toBe(`已保存 ${clock}`)
    expect(els.get('status-save')?.className).toBe('status-item status-save is-saved')
  })

  it('保存失败持续提示到下一次保存开始；下一次成功后撤下', () => {
    noteSaveStart('tab-1')
    noteSaveEnd('tab-1', 'failed')
    expect(text('status-save')).toBe('保存失败')
    expect(els.get('status-save')?.className).toBe('status-item status-save is-failed')
    noteSaveStart('tab-1')
    expect(text('status-save')).toBe('未保存')
    tab = { ...makeTab(false), path: '/tmp/a.md' }
    noteSaveEnd('tab-1', 'saved')
    expect(text('status-save')).toMatch(/^已保存 \d{2}:\d{2}$/)
  })

  it('取消另存为：不算失败，回到按脏状态显示', () => {
    noteSaveStart('tab-1')
    noteSaveEnd('tab-1', 'cancelled')
    expect(text('status-save')).toBe('未保存')
    noteSaveEnd('tab-1', 'failed')
    noteSaveStart('tab-1')
    noteSaveEnd('tab-1', 'cancelled')
    expect(text('status-save')).toBe('未保存')
  })
})

describe('显示开关', () => {
  it('html.no-status-bar 随持久化开关：默认显示，关闭后挂类，再打开摘类', () => {
    expect(toggleClass).toHaveBeenLastCalledWith('no-status-bar', false)
    setStatusBarVisible(false)
    initStatusBar(
      () => tab,
      () => {},
    )
    expect(toggleClass).toHaveBeenLastCalledWith('no-status-bar', true)
    setStatusBarVisible(true)
    initStatusBar(
      () => tab,
      () => {},
    )
    expect(toggleClass).toHaveBeenLastCalledWith('no-status-bar', false)
  })
})
