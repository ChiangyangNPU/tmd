/**
 * 图标注册表：iconSvg 的纯函数部分（mountIcons 依赖 DOM，不在 node 测试环境覆盖）。
 */
import { describe, it, expect } from 'vitest'
import { iconSvg } from '../icons'

describe('iconSvg 图标标记', () => {
  it('默认 16px，输出跟随 currentColor 的描边 SVG，并对读屏隐藏', () => {
    const svg = iconSvg('close')
    expect(svg).toContain('width="16"')
    expect(svg).toContain('height="16"')
    expect(svg).toContain('viewBox="0 0 24 24"')
    expect(svg).toContain('stroke="currentColor"')
    expect(svg).toContain('aria-hidden="true"')
    expect(svg).toContain('<path')
  })

  it('尺寸可指定（正方形）', () => {
    expect(iconSvg('moon', 12)).toContain('width="12"')
    expect(iconSvg('moon', 12)).toContain('height="12"')
  })

  it('未注册的图标名返回空串而不是抛错', () => {
    expect(iconSvg('constructor' as never)).toBe('')
    expect(iconSvg('' as never)).toBe('')
  })

  it('每个图标都有图形节点，且不含脚本类标签', () => {
    for (const name of [
      'sidebar',
      'pencil',
      'columns',
      'code',
      'moon',
      'sun',
      'more',
      'close',
      'chevron-up',
      'chevron-down',
      'chevron-right',
      'check',
      'sliders',
    ] as const) {
      const svg = iconSvg(name)
      expect(/<(path|circle|rect|line|polyline)\b/.test(svg), name).toBe(true)
      expect(/<(script|foreignObject|image)\b/i.test(svg), name).toBe(false)
    }
  })
})
