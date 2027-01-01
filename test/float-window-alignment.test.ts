import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  computeInitialWindowSize,
  FLOAT_BAR_HEIGHT,
  FLOAT_BAR_HEIGHT_MIN,
  floatBarHeight,
} from '../src/common/float-window'

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
}

const FLOAT_PLAYER = readSource('../src/components/floats/FloatPlayer.vue')
const APP_SCSS = readSource('../src/renderer/src/assets/css/app.scss')
const FLUID_SCSS = readSource('../src/renderer/src/assets/css/_fluid.scss')
const FLOAT_WINDOW_RS = readSource('../src-tauri/src/float_window.rs')

describe('浮窗标题栏曲线', () => {
  it('栏高锚在 320 → 1200，两端分别封在 30 / 34', () => {
    expect(FLOAT_BAR_HEIGHT).toBe(34)
    expect(FLOAT_BAR_HEIGHT_MIN).toBe(30)
    expect(floatBarHeight(240)).toBe(30)
    expect(floatBarHeight(320)).toBe(30)
    expect(floatBarHeight(734)).toBe(32)
    expect(floatBarHeight(900)).toBe(33)
    expect(floatBarHeight(1200)).toBe(34)
    expect(floatBarHeight(1400)).toBe(34)

    let previous = floatBarHeight(300)
    for (let width = 310; width <= 1260; width += 10) {
      const height = floatBarHeight(width)
      expect(height).toBeGreaterThanOrEqual(previous)
      expect(height - previous).toBeLessThanOrEqual(1)
      previous = height
    }
  })

  it('建窗总高扣掉视频区后，正好是同一宽度对应的栏高', () => {
    const hd = { x: 0, y: 0, width: 1920, height: 1080 }
    expect(computeInitialWindowSize(16 / 9, hd)).toEqual({ w: 864, h: 486 + floatBarHeight(864) })
    expect(computeInitialWindowSize(9 / 16, hd)).toEqual({ w: 408, h: 726 + floatBarHeight(408) })
    const mid = { x: 0, y: 0, width: 1440, height: 900 }
    expect(computeInitialWindowSize(16 / 9, mid)).toEqual({ w: 734, h: 413 + floatBarHeight(734) })
  })
})

describe('浮窗尺寸轴跨端同源', () => {
  it('tS 与 Rust 的栏高常量和宽度终点一致', () => {
    expect(FLOAT_WINDOW_RS).toContain('const FLOAT_BAR_HEIGHT: f64 = 34.0;')
    expect(FLOAT_WINDOW_RS).toContain('const FLOAT_BAR_WIDTH_END: f64 = 1200.0;')
  })

  it('sCSS 使用 320 → 1200 的共享步长和 1.3 的统一续长', () => {
    expect(APP_SCSS).toContain('--fp-step: calc((100vw - 320px) / 880);')
    expect(FLUID_SCSS).toContain('$growth: 1.3;')
  })

  it('标题栏高度、按钮、图标与间距走同一组封顶曲线', () => {
    expect(FLOAT_PLAYER).toContain('--bar-h: #{fp(30px, 34px, 1)};')
    expect(FLOAT_PLAYER).toContain('--bar-btn-w: #{fp(28px, 48px, 1)};')
    expect(FLOAT_PLAYER).toContain('--bar-icon-size: #{fp(13px, 16px, 1)};')
    expect(FLOAT_PLAYER).toContain('gap: #{fp(6px, 9px, 1)};')
  })

  it('标题栏内按钮、头像、徽章与标题文字均在 1200px 处同步封顶', () => {
    expect(FLOAT_PLAYER).toContain('width: fp(24px, 28px, 1);')
    expect(FLOAT_PLAYER).toContain('height: fp(24px, 28px, 1);')
    expect(FLOAT_PLAYER).toContain('padding: 2px fp(6px, 8px, 1);')
    expect(FLOAT_PLAYER).toContain('font-size: fp(10px, 11px, 1);')
    expect(FLOAT_PLAYER).toContain('width: fp(20px, 22px, 1);')
    expect(FLOAT_PLAYER).toContain('height: fp(20px, 22px, 1);')
    expect(FLOAT_PLAYER).toContain('font-size: fp(12px, 13px, 1);')
  })
})
