/** 成员自由文本字段的解析（纯函数，可脱离 Electron 单测）。解析口径收在这里，页面与详情抽屉共用 */

/** 特长 / 兴趣爱好的分隔符：中英文逗号、顿号、分号、斜杠、竖线都出现过 */
const TAG_SPLIT_REGEX = /[,，、;；/|]+/

/** 经历字段的换行标记：接口用 <br> / <br/> 分行 */
const EXPERIENCE_BREAK_REGEX = /<br\s*\/?>/i

/** 自由文本 → 药丸标签数组：按常见分隔符拆分、去空白、丢空项 */
export function toTags(value: string | undefined): string[] {
  return (value || '').split(TAG_SPLIT_REGEX).map(tag => tag.trim()).filter(Boolean)
}

/** 经历 → 行数组：按 <br> 拆行后去空白、丢空行。返回数组而非拼 HTML，避免 v-html 引入 XSS */
export function toExperienceLines(value: string | undefined): string[] {
  return (value || '').split(EXPERIENCE_BREAK_REGEX).map(line => line.trim()).filter(Boolean)
}

/**
 * 姓名拼音 → 展示文本：
 * 源数据三种写法混用，只有「整串全小写」（`zhang yuge`）与全大写需要补词首大写；
 * 已带大写的（`Ju JingYi` / `Zhang Yuge`）原样保留，不压平原有的驼峰。
 * 另收掉多余空白；不含拉丁字母的值当脏数据处理成空串 → 调用方回退 abbr。
 * 幂等：formatPinyin(formatPinyin(x)) === formatPinyin(x)，搜索与展示共用结果依赖这条性质。
 */
export function formatPinyin(raw: string | undefined): string {
  const value = (raw || '').replace(/\s+/g, ' ').trim()
  if (!/[a-z]/i.test(value))
    return ''
  if (value === value.toLowerCase() || value === value.toUpperCase())
    return value.toLowerCase().split(' ').map(toTitleWord).join(' ')
  return value
}

function toTitleWord(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

/** 卡片第二行与搜索共用的拼音文本：拼音优先，缺失回退缩写 */
export function pinyinLine(member: Pick<{ pinyin: string, abbr: string }, 'pinyin' | 'abbr'>): string {
  return formatPinyin(member.pinyin) || member.abbr
}
