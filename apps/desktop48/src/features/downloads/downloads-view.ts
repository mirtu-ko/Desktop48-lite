/** 下载 / 录制任务中心的纯展示辅助：状态标签、类型分组与文件名约定。 */
export type MediaTaskKind = "download" | "record";

export interface TaskStateBadge {
  label: string;
  color: string;
  background: string;
  border: string;
}

export function taskKindLabel(kind: MediaTaskKind): string {
  return kind === "record" ? "直播录制" : "回放下载";
}

export function isTaskActive(state: string): boolean {
  return state === "running" || state === "stopping" || state === "recording" || state === "downloading";
}

export function taskStateBadge(state: string): TaskStateBadge {
  if (state === "running" || state === "recording" || state === "downloading") {
    return { label: "运行中", color: "#564aa6", background: "rgba(116,103,199,0.12)", border: "rgba(116,103,199,0.24)" };
  }
  if (state === "stopping") {
    return { label: "正在收尾", color: "#8a6208", background: "rgba(229,160,13,0.14)", border: "rgba(229,160,13,0.26)" };
  }
  if (state === "completed") {
    return { label: "已完成", color: "#3f6212", background: "#f0f9eb", border: "#c8e6b8" };
  }
  if (state === "failed") {
    return { label: "失败", color: "#be123c", background: "#fff1f2", border: "#fecdd3" };
  }
  if (state === "interrupted") {
    return { label: "已中断", color: "#8a6208", background: "#fff7e6", border: "#f3dca6" };
  }
  return { label: "已取消", color: "#68617c", background: "#f4f4f6", border: "#e4e2ea" };
}

/**
 * 原版 Tools.taskFilename 的优化版：成员/主播名 + 空格 + `YYYYMMDDHHmm` + 扩展名。
 * - 去掉文件系统非法字符并压缩空白/连续下划线，避免出现 `主播名2026...` 这种黏连；
 * - 限制名称长度，保留中文成员名可读性；
 * - 下载与录制统一使用空格分隔，任务中心与下载目录一眼可辨。
 */
export function taskFileName(realName: string, startTimeMs: number, ext: string, separator = " "): string {
  const safeName = Array.from(
    (realName || "回放")
      .trim()
      .replace(/[/\\:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/_+/g, "_")
      .replace(/^[\s._]+|[\s._]+$/g, ""),
  )
    .slice(0, 60)
    .join("")
    .trim() || "回放";
  const date = Number.isFinite(startTimeMs) && startTimeMs > 0 ? new Date(startTimeMs) : new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}`;
  const cleanExt = ext.replace(/^\./, "").toLowerCase();
  const sep = separator === "" ? " " : separator;
  return `${safeName}${sep}${stamp}.${cleanExt}`;
}
