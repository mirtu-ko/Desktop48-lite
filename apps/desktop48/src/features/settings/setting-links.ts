/**
 * 设置页「关于」组的静态清单：友情链接与参考项目致谢（迁移自原版 data/setting-links.ts）。
 *
 * 纯数据 + 展示辅助，改链接不用碰组件；原版的内联 SVG 品牌图形在 NSH 里
 * 没有对应的内联路径渲染能力，统一用首字/缩写磁贴呈现（logo 语义由颜色保留）。
 */

export interface FriendLink {
  name: string;
  url: string;
  abbr: string;
  color: string;
}

export interface ReferenceProject {
  name: string;
  url: string;
  role: string;
}

export const friendLinks: readonly FriendLink[] = [
  { name: "SNH48 官方网站", url: "https://www.snh48.com/", abbr: "SNH", color: "#8fd3f6" },
  { name: "SNH48 官方直播", url: "https://live.48.cn/", abbr: "Live", color: "#7467c7" },
  { name: "口袋48 APP", url: "https://h5.48.cn/pocket48/index_pc.html", abbr: "48", color: "#ec4899" },
  { name: "塞纳河48 APP", url: "https://www.ckg48.cn/", abbr: "CKG", color: "#a855f7" },
  { name: "新浪微博", url: "https://weibo.com/u/2689280541", abbr: "微博", color: "#e6162d" },
  { name: "哔哩哔哩", url: "https://space.bilibili.com/2832224", abbr: "B站", color: "#00a1d6" },
  { name: "YouTube", url: "https://www.youtube.com/@SNH48Official", abbr: "YT", color: "#ff0000" },
  { name: "Desktop48", url: "https://48.v2ing.com/", abbr: "D48", color: "#7467c7" },
  { name: "GitHub 仓库", url: "https://github.com/mirtu-ko/Desktop48-lite", abbr: "GH", color: "#24292f" },
];

export const referenceProjects: readonly ReferenceProject[] = [
  { name: "Jarvay/desktop48", url: "https://github.com/Jarvay/desktop48", role: "参考项目" },
  { name: "yk1z/yaya_msg", url: "https://github.com/yk1z/yaya_msg", role: "房间消息" },
];

/** 展示链接域名；解析失败原样返回。 */
export function linkHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}
