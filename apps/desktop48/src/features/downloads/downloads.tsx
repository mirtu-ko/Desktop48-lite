/** 全局右下角下载入口 + 任务中心卡片（回放下载 / 直播录制）。 */
import { Image, Scroll, Text, View, signal, windowSize, type KeyEvent, type PressEvent } from "nsh";
import { Dialog } from "nsh/base";
import { openPath } from "nsh/desktop";
import type { MediaTask } from "desktop48-native";
import type { AppStore } from "../../app/store";
import { UI_ICONS } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/button";
import { showToast } from "../../shared/ui/toast";
import { MODAL_BACKDROP, MOTION_SURFACE } from "../../shared/ui/chrome";
import {
  isTaskActive,
  taskFileName,
  taskKindLabel,
  taskStateBadge,
  type MediaTaskKind,
} from "./downloads-view";

export { taskFileName };

const DOWNLOAD_GREEN = "#10b981";
const RECORD_ROSE = "#f43f5e";

export function DownloadsEntry(props: { store: AppStore; onOpen: () => void }) {
  const hovered = signal(false);
  const runningCount = (): number => props.store.tasks.snapshot().filter((task) => isTaskActive(task.state)).length;
  const countText = () => (runningCount() > 99 ? "99+" : String(runningCount()));
  return (
    <Button
      testID="downloads-entry"
      accessibilityLabel="downloads-entry"
      onPress={() => {
        props.store.tasks.refresh();
        props.onOpen();
      }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      class="items-center justify-center"
      style={{
        position: "absolute",
        right: 18,
        bottom: 26,
        zIndex: 96,
        width: 44,
        height: 44,
        padding: 0,
        borderRadius: 999,
        backgroundColor: "#0d9668",
        backgroundImage: "linear-gradient(135deg, #0b7f5c, #10b981)",
        boxShadow: hovered()
          ? [{ x: 0, y: 10, blur: 24, spread: -8, color: "rgba(16,185,129,0.55)" }, { x: 0, y: 4, blur: 12, spread: -2, color: "rgba(55,42,108,0.16)" }]
          : [{ x: 0, y: 6, blur: 16, spread: -6, color: "rgba(16,185,129,0.48)" }, { x: 0, y: 2, blur: 6, spread: -2, color: "rgba(55,42,108,0.12)" }],
        transform: hovered() ? "translateY(-2px) scale(1.06)" : undefined,
      }}
    >
      <Image src={UI_ICONS.download} style={{ width: 21, height: 21, tintColor: "#ffffff" }} />
      <If when={runningCount() > 0}>
        <View
          testID="downloads-entry-badge"
          class="items-center justify-center"
          style={{
            position: "absolute",
            top: -4,
            right: -4,
            minWidth: 18,
            height: 18,
            paddingLeft: 4,
            paddingRight: 4,
            borderRadius: 999,
            backgroundColor: "#ef4444",
            borderWidth: 2,
            borderColor: "#ffffff",
            boxShadow: [{ x: 0, y: 2, blur: 6, spread: -1, color: "rgba(239,68,68,0.42)" }],
          }}
        >
          <Text style={{ fontSize: 10, fontWeight: 700, lineHeight: 12, color: "#ffffff" }}>{countText()}</Text>
        </View>
      </If>
    </Button>
  );
}

interface TaskGroup {
  kind: MediaTaskKind;
  title: string;
  icon: typeof UI_ICONS.download;
  color: string;
  emptyText: string;
}

const TASK_GROUPS: readonly TaskGroup[] = [
  { kind: "record", title: "直播录制", icon: UI_ICONS.camera, color: RECORD_ROSE, emptyText: "暂无录制任务" },
  { kind: "download", title: "回放下载", icon: UI_ICONS.download, color: DOWNLOAD_GREEN, emptyText: "暂无下载任务" },
];

function mixHex(hex: string, target: string, ratio: number): string {
  const parse = (value: string) => {
    const clean = value.replace("#", "");
    return [0, 2, 4].map((offset) => Number.parseInt(clean.slice(offset, offset + 2), 16));
  };
  const a = parse(hex);
  const b = parse(target);
  return `#${a.map((channel, index) => Math.round(channel * ratio + b[index] * (1 - ratio)).toString(16).padStart(2, "0")).join("")}`;
}

function alphaHex(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((offset) => Number.parseInt(clean.slice(offset, offset + 2), 16));
  return `rgba(${r},${g},${b},${alpha})`;
}

function formatTaskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${Math.floor(bytes)} B`;
}

export function DownloadsCard(props: { store: AppStore; onClose: () => void }) {
  const activeKind = signal<MediaTaskKind>("download");
  const tasks = (): MediaTask[] => props.store.tasks.snapshot();
  const groupTasks = (kind: MediaTaskKind): MediaTask[] => tasks().filter((task) => task.kind === kind);
  const activeGroup = (): TaskGroup => TASK_GROUPS.find((group) => group.kind === activeKind()) ?? TASK_GROUPS[1];
  const runningCount = (): number => TASK_GROUPS.reduce((sum, group) => sum + groupTasks(group.kind).filter((task) => isTaskActive(task.state)).length, 0);
  const finishedCount = (): number => tasks().filter((task) => !isTaskActive(task.state)).length;
  const cardWidth = () => Math.min(windowSize().width * 0.88, 820);
  const cardHeight = () => Math.min(windowSize().height * 0.84, 560);
  const sideWidth = () => Math.min(250, Math.max(200, cardWidth() * 0.28));
  const openedAt = Date.now();

  function handleOverlayPress(event: PressEvent) {
    if (Date.now() - openedAt < 260) return;
    const screen = windowSize();
    const width = cardWidth();
    const height = cardHeight();
    const left = (screen.width - width) / 2;
    const top = (screen.height - height) / 2;
    const x = event.pagePosition.x;
    const y = event.pagePosition.y;
    if (x < left || x > left + width || y < top || y > top + height) props.onClose();
  }

  function handleKeyDown(event: KeyEvent) {
    if (event.key === "Escape") props.onClose();
  }

  async function openSaveFolder(task: MediaTask) {
    if (!task.saveDirectory) {
      showToast("保存目录不可用", "error");
      return;
    }
    try {
      await openPath(task.saveDirectory);
    } catch {
      showToast("无法打开保存目录，请检查目录是否存在", "error");
    }
  }

  function stopTask(task: MediaTask) {
    try {
      props.store.tasks.stop(task.kind, task.liveId);
    } catch (caught) {
      showToast(`停止任务失败：${String(caught).replace(/^Error:\s*/, "")}`, "error");
    }
  }

  function removeTask(task: MediaTask) {
    try {
      props.store.tasks.remove(task.kind, task.liveId);
    } catch (caught) {
      showToast(`移除任务失败：${String(caught).replace(/^Error:\s*/, "")}`, "error");
    }
  }

  return (
    <Dialog
      open
      animation="fade"
      testID="downloads-card-dialog"
      accessibilityLabel="任务中心"
      closeOnEscape
      onCancel={props.onClose}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center", padding: 0, backgroundColor: "transparent" }}
      backdropStyle={MODAL_BACKDROP}
    >
      <View
        testID="downloads-card-overlay"
        onPress={handleOverlayPress}
        style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center" }}
      >
        <View
          testID="downloads-card"
          class="flex-row overflow-hidden"
          onKeyDown={handleKeyDown}
          style={{
            width: cardWidth(),
            height: cardHeight(),
            position: "relative",
            borderRadius: 18,
            backgroundColor: "#fffdfd",
            borderWidth: 1,
            borderColor: "#e3dff0",
            boxShadow: [{ x: 0, y: 14, blur: 38, spread: 0, color: "rgba(55,42,108,0.14)" }],
          }}
        >
          {/* 左栏：任务类型切换 */}
          <View
            style={{
              width: sideWidth(),
              height: "100%",
              flexShrink: 0,
              position: "relative",
              overflow: "hidden",
              backgroundColor: "#f7f5fc",
              borderRightWidth: 1,
              borderRightColor: "#ece8f6",
            }}
          >
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: 0,
                bottom: 0,
                backgroundImage: `radial-gradient(120% 70% at 0% 0%, ${alphaHex(activeGroup().color, 0.18)}, transparent 70%), linear-gradient(160deg, ${alphaHex(activeGroup().color, 0.06)}, rgba(255,255,255,0.4))`,
                pointerEvents: "none",
              }}
            />
            <Scroll class="flex-1 min-h-0" contentClass="items-center" style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 24, paddingBottom: 20 }}>
              <View
                class="items-center justify-center"
                style={{
                  width: 84,
                  height: 84,
                  borderRadius: 24,
                  backgroundColor: alphaHex(activeGroup().color, 0.14),
                  borderWidth: 1,
                  borderColor: alphaHex(activeGroup().color, 0.22),
                }}
              >
                <Image src={activeGroup().icon} style={{ width: 36, height: 36, tintColor: activeGroup().color }} />
              </View>
              <Text style={{ marginTop: 14, fontSize: 20, fontWeight: 700, lineHeight: 26, color: "#1f1b2e" }}>任务中心</Text>
              <Text style={{ marginTop: 5, fontSize: 12, lineHeight: 17, color: "#8e87a3" }}>{`进行中 ${runningCount()} · 已完成 ${finishedCount()}`}</Text>
              <View style={{ width: "100%", marginTop: 18, gap: 8 }}>
                {TASK_GROUPS.map((group) => {
                  const active = activeKind() === group.kind;
                  const count = groupTasks(group.kind).length;
                  return (
                    <Button
                      testID={`downloads-kind-${group.kind}`}
                      accessibilityLabel={`downloads-kind-${group.kind}`}
                      onPress={() => activeKind.set(group.kind)}
                      class={`flex-row items-center ${MOTION_SURFACE}`}
                      style={{
                        width: "100%",
                        gap: 10,
                        paddingLeft: 12,
                        paddingRight: 12,
                        paddingTop: 10,
                        paddingBottom: 10,
                        borderRadius: 12,
                        backgroundColor: active ? alphaHex(group.color, 0.12) : "rgba(255,255,255,0.72)",
                        borderWidth: 1,
                        borderColor: active ? alphaHex(group.color, 0.42) : "#ece8f4",
                      }}
                    >
                      <Image src={group.icon} style={{ width: 16, height: 16, flexShrink: 0, tintColor: group.color }} />
                      <Text style={{ flex: 1, fontSize: 13, fontWeight: 600, color: active ? mixHex(group.color, "#24223a", 0.38) : "#433d57", textAlign: "left" }}>{group.title}</Text>
                      <View
                        class="items-center justify-center"
                        style={{
                          minWidth: 20,
                          height: 20,
                          paddingLeft: 7,
                          paddingRight: 7,
                          borderRadius: 999,
                          backgroundColor: alphaHex(group.color, 0.14),
                        }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: 600, color: mixHex(group.color, "#24223a", 0.38) }}>{String(count)}</Text>
                      </View>
                    </Button>
                  );
                })}
              </View>
            </Scroll>
          </View>

          {/* 右栏：任务列表 */}
          <View class="flex-1 min-w-0" style={{ height: "100%" }}>
            <View class="flex-row items-center" style={{ gap: 8, paddingLeft: 20, paddingRight: 20, paddingTop: 18, paddingBottom: 14 }}>
              <Text style={{ fontSize: 15, fontWeight: 600, color: "#1f1b2e" }}>{activeGroup().title}</Text>
              <Text style={{ fontSize: 12, color: "#8e87a3" }}>{`${groupTasks(activeKind()).length} 个任务`}</Text>
            </View>
            <Scroll class="flex-1 min-h-0" contentClass="gap-2" testID="downloads-task-list" style={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
              <If when={groupTasks(activeKind()).length === 0}>
                <View
                  class="items-center justify-center"
                  style={{ minHeight: 220, gap: 10, borderRadius: 14, borderWidth: 1, borderStyle: "dashed", borderColor: "#e3dff0", backgroundColor: "rgba(250,248,253,0.62)" }}
                >
                  <Image src={activeGroup().icon} style={{ width: 30, height: 30, tintColor: "#c9c2dc" }} />
                  <Text style={{ fontSize: 13, color: "#9a94ab" }}>{activeGroup().emptyText}</Text>
                </View>
              </If>
              {groupTasks(activeKind()).map((task) => {
                const group = activeGroup();
                const active = isTaskActive(task.state);
                const badge = taskStateBadge(task.state);
                return (
                  <View
                    testID={`downloads-task-${task.kind}-${task.liveId}`}
                    class="flex-row items-center"
                    style={{ gap: 12, paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12, borderRadius: 12, backgroundColor: "#f8f7fb", borderWidth: 1, borderColor: "#efecf6" }}
                  >
                    <View
                      class="items-center justify-center"
                      style={{
                        position: "relative",
                        width: 40,
                        height: 40,
                        flexShrink: 0,
                        borderRadius: 12,
                        backgroundColor: alphaHex(group.color, 0.12),
                        borderWidth: 1,
                        borderColor: alphaHex(group.color, 0.22),
                      }}
                    >
                      <Image src={group.icon} style={{ width: 19, height: 19, tintColor: group.color }} />
                      <If when={active}>
                        <View style={{ position: "absolute", top: -3, right: -3, width: 10, height: 10, borderRadius: 999, backgroundColor: group.color, borderWidth: 2, borderColor: "#fffdfd" }} />
                      </If>
                    </View>
                    <View class="flex-1 min-w-0" style={{ gap: 3 }}>
                      <Text style={{ fontSize: 13.5, fontWeight: 600, color: "#1f1b2e", numberOfLines: 1 }}>{task.fileName}</Text>
                      <If when={active && task.elapsed !== ""}>
                        <Text style={{ fontSize: 12, fontWeight: 500, color: mixHex(group.color, "#24223a", 0.38) }}>{`${task.kind === "record" ? "已录制" : "已下载"} ${task.elapsed}`}</Text>
                      </If>
                      <If when={task.filePath !== ""}>
                        <Text style={{ fontSize: 11.5, color: "#8e87a3", numberOfLines: 1 }}>{task.filePath}</Text>
                      </If>
                      <If when={(task.error || "") !== "" && task.state === "failed"}>
                        <Text style={{ fontSize: 11.5, color: "#be123c", numberOfLines: 2 }}>{task.error}</Text>
                      </If>
                      <If when={!active && task.bytes > 0}>
                        <Text style={{ fontSize: 11, color: "#9a94ab" }}>{`文件大小 ${formatTaskBytes(task.bytes)}`}</Text>
                      </If>
                    </View>
                    <View
                      class="rounded-full"
                      style={{ flexShrink: 0, paddingLeft: 9, paddingRight: 9, paddingTop: 3, paddingBottom: 3, backgroundColor: badge.background, borderWidth: 1, borderColor: badge.border }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: 600, color: badge.color }}>{badge.label}</Text>
                    </View>
                    <View class="flex-row items-center" style={{ flexShrink: 0, gap: 6 }}>
                      <If when={active}>
                        <Button
                          testID={`downloads-task-stop-${task.kind}-${task.liveId}`}
                          accessibilityLabel={`结束任务 ${task.fileName}`}
                          disabled={task.state === "stopping"}
                          onPress={() => stopTask(task)}
                          class={`rounded-full ${MOTION_SURFACE}`}
                          style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, backgroundColor: task.state === "stopping" ? "#f3f1fa" : "#fff1f2", borderWidth: 1, borderColor: task.state === "stopping" ? "#e4e1ee" : "#fecdd3" }}
                        >
                          <Text style={{ fontSize: 11.5, fontWeight: 600, color: task.state === "stopping" ? "#9a94ab" : "#be123c" }}>{task.state === "stopping" ? "正在收尾…" : "结束"}</Text>
                        </Button>
                      </If>
                      <If when={!active}>
                        <Button
                          testID={`downloads-task-open-${task.kind}-${task.liveId}`}
                          accessibilityLabel={`打开文件夹 ${task.fileName}`}
                          onPress={() => { void openSaveFolder(task); }}
                          class={`rounded-full ${MOTION_SURFACE}`}
                          style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, backgroundColor: "#efecfb" }}
                        >
                          <Text style={{ fontSize: 11.5, fontWeight: 600, color: "#564aa6" }}>打开文件夹</Text>
                        </Button>
                        <Button
                          testID={`downloads-task-remove-${task.kind}-${task.liveId}`}
                          accessibilityLabel={`移除任务 ${task.fileName}`}
                          onPress={() => removeTask(task)}
                          class={`rounded-full ${MOTION_SURFACE}`}
                          style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, backgroundColor: "#f4f2f9" }}
                        >
                          <Text style={{ fontSize: 11.5, fontWeight: 600, color: "#68617c" }}>移除</Text>
                        </Button>
                      </If>
                    </View>
                  </View>
                );
              })}
            </Scroll>
          </View>

          <Button
            testID="downloads-card-close"
            accessibilityLabel="关闭任务中心"
            onPress={props.onClose}
            class="items-center justify-center rounded-full"
            style={{ position: "absolute", top: 12, right: 12, width: 28, height: 28, padding: 0, backgroundColor: "rgba(116,103,199,0.09)" }}
          >
            <Image src={UI_ICONS.close} style={{ width: 12, height: 12, tintColor: "#68617c" }} />
          </Button>
        </View>
      </View>
    </Dialog>
  );
}

export { taskKindLabel };
