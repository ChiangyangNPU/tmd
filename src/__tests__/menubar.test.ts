/**
 * 窗口内菜单栏：定位 / 循环下标的纯函数，以及「模板 ↔ 分发 ↔ 文案」的对齐校验。
 *
 * 菜单面板是静态模板，条目动作靠 data-menu-action 字符串关联到 main.ts 的处理表——
 * 写错一个字母就是「点了没反应」，运行时没有任何报错。这里扫描模板源码逐项核对
 * （与 menu-labels.test.ts 扫描 menu.rs 同一思路）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { clampPopupLeft, cycleIndex } from '../menubar'
import { loadShortcuts } from '../shortcuts'

const root = resolve(__dirname, '../..')
// 注释里写着示例标记（data-menu-action="recent::路径"，实际由 JS 运行时生成），扫描前剥掉
const template = readFileSync(resolve(root, 'src/templates/menubar.html'), 'utf8').replace(
  /<!--[\s\S]*?-->/g,
  '',
)
const indexHtml = readFileSync(resolve(root, 'index.html'), 'utf8')
const mainTs = readFileSync(resolve(root, 'src/main.ts'), 'utf8')

const locales = ['zh-CN', 'zh-Hant', 'en'].map((name) => ({
  name,
  data: JSON.parse(readFileSync(resolve(root, `src/locales/${name}.json`), 'utf8')) as Record<
    string,
    unknown
  >,
}))

/** index.html 里菜单栏本体（<nav id="menubar">）的片段 */
function navSource(): string {
  const start = indexHtml.indexOf('<nav id="menubar"')
  const end = indexHtml.indexOf('</nav>', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return indexHtml.slice(start, end)
}

/** main.ts 菜单处理表（menuHandlers）的键：原生菜单事件 / 命令面板 / 菜单栏共用的动作名 */
function menuHandlerActions(): string[] {
  const start = mainTs.indexOf('const menuHandlers')
  const end = mainTs.indexOf('const dispatchMenuAction', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return [...mainTs.slice(start, end).matchAll(/^\s+'?([a-z-]+)'?:/gm)].map((m) => m[1])
}

function resolveKey(data: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((obj, part) => {
    if (obj == null || typeof obj !== 'object') return undefined
    return (obj as Record<string, unknown>)[part]
  }, data)
}

describe('clampPopupLeft（下拉面板左缘）', () => {
  it('放得下时对齐到顶层按钮左缘', () => {
    expect(clampPopupLeft(240, 220, 980)).toBe(240)
  })

  it('右侧放不下时左移到贴住视口右缘（留 8px）', () => {
    expect(clampPopupLeft(800, 220, 980)).toBe(752)
  })

  it('面板比视口还宽时也不越过左缘的最小边距', () => {
    expect(clampPopupLeft(30, 1200, 980)).toBe(8)
  })
})

describe('cycleIndex（环形下标）', () => {
  it('越界时绕回另一端', () => {
    expect(cycleIndex(0, -1, 5)).toBe(4)
    expect(cycleIndex(4, 1, 5)).toBe(0)
    expect(cycleIndex(2, 1, 5)).toBe(3)
    expect(cycleIndex(2, -1, 5)).toBe(1)
  })

  it('长度为 0 时恒为 0（不产生 NaN）', () => {
    expect(cycleIndex(0, 1, 0)).toBe(0)
  })
})

describe('菜单栏模板对齐校验', () => {
  const actions = [...template.matchAll(/data-menu-action="([^"]+)"/g)].map((m) => m[1])

  it('每个条目动作都有处理者：菜单处理表 / fmt-* 格式命令 / 渲染层本地处理的几项', () => {
    // 与 macOS 原生菜单的同名项在壳内处理（自动保存勾选 / 重新载入 / 全屏）或属系统
    // 预定义项（编辑组），窗口内菜单栏由 main.ts 的 wireMenubar 在渲染层对应实现
    const local = [
      'autosave',
      'view-reload',
      'view-fullscreen',
      'edit-undo',
      'edit-redo',
      'edit-cut',
      'edit-copy',
      'edit-paste',
      'edit-select-all',
    ]
    const handled = new Set([...menuHandlerActions(), ...local])
    expect(menuHandlerActions().length).toBeGreaterThan(10)
    const missing = actions.filter((a) => !handled.has(a) && !a.startsWith('fmt-'))
    expect(missing, '模板里有动作没有处理者').toEqual([])
  })

  it('data-shortcut-action 都是快捷键配置里真实存在的动作名', () => {
    const shortcuts = loadShortcuts()
    const unknown = [...template.matchAll(/data-shortcut-action="([^"]+)"/g)]
      .map((m) => m[1])
      .filter((action) => !(action in shortcuts))
    expect(unknown, '快捷键提示引用了不存在的动作').toEqual([])
  })

  it('五个顶层菜单各自指向一个存在的面板，面板不多不少', () => {
    const roots = [...navSource().matchAll(/data-menu="([^"]+)"/g)].map((m) => m[1])
    expect(roots).toEqual([
      'menubar-file',
      'menubar-edit',
      'menubar-view',
      'menubar-export',
      'menubar-format',
    ])
    const popups = [...template.matchAll(/<div id="([^"]+)" class="more-menu menubar-popup"/g)].map(
      (m) => m[1],
    )
    expect(popups).toEqual(roots)
  })

  it.each(locales)('模板与顶层按钮的文案键在 $name 语言包里都存在', ({ name, data }) => {
    const keys = [...template.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].map((m) => m[1])
    keys.push(...[...navSource().matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)].map((m) => m[1]))
    expect(keys.length).toBeGreaterThan(40)
    const missing = keys.filter((key) => typeof resolveKey(data, key) !== 'string')
    expect(missing, `${name}.json 缺键`).toEqual([])
  })

  it('勾选态条目初值均为未勾选（展开时由 menubar.ts 按实际状态写入）', () => {
    const checked = [...template.matchAll(/role="menuitemcheckbox"[^>]*aria-checked="([^"]+)"/g)]
    expect(checked.map((m) => m[1])).toEqual(['false', 'false'])
  })
})
