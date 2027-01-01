/**
 * Desktop48 自有服务域名与入口地址（唯一来源，主进程与渲染层共用）。
 *
 * 边界：
 * - 仅收敛自有站点与下载镜像（48.v2ing.com / dl.v2ing.com），后续换域名或拆子域只改这里；
 * - 第三方业务域（48.cn / snh48.com / bilibili.com / github.com 等）留在各自模块；
 * - Umami 统计域名继续走构建期环境变量 VITE_UMAMI_*（见 common/umami-config.ts）。
 */

/** 产品官网与 API 统一 origin */
export const SITE_ORIGIN = 'https://48.v2ing.com'

/** 安装包与更新清单镜像 origin */
export const DOWNLOAD_MIRROR_ORIGIN = 'https://dl.v2ing.com'

/** 官网首页 / 手动下载落地页 */
export const DOWNLOAD_PAGE_URL = `${SITE_ORIGIN}/`

/** 反馈公开回复页 */
export const FEEDBACK_REPLY_URL = `${SITE_ORIGIN}/feedback`

/** 问题反馈上报接口（显式标注 string，便于按空串开关端点而不触发恒真类型检查） */
export const FEEDBACK_API_URL: string = `${SITE_ORIGIN}/api/feedback`

/** 远程紧急开关配置接口 */
export const REMOTE_CONFIG_URL: string = `${SITE_ORIGIN}/api/remote-config`

/** 镜像站基址：安装包与 latest*.yml / latest.json 同源 */
export const MIRROR_BASE = DOWNLOAD_MIRROR_ORIGIN
