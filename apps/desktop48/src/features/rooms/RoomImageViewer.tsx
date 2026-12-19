import { Image, PanResponder, Text, View, effect, signal, windowSize, type KeyEvent, type PressEvent, type ViewRef } from "nsh";
import { Dialog } from "nsh/base";
import { Button } from "../../shared/ui/button";
import { IMAGE_VIEWER_BACKDROP } from "../../shared/ui/chrome";
import { UI_ICONS } from "../../shared/ui/icons";
import {
  ROOM_IMAGE_MAX_ZOOM,
  applyRoomImagePinchZoom,
  applyRoomImageWheelZoom,
  rotateRoomImage,
  stepRoomImageIndex,
  stepRoomImageZoom,
  type RoomImagePreviewItem,
} from "./room-image-preview";

type IconSource = (typeof UI_ICONS)[keyof typeof UI_ICONS];

const VIEWER_ACTION_BG = "#606266";
const VIEWER_ACTION_HOVER = "#7467c7";

function ViewerToolButton(props: {
  label: string;
  icon: IconSource;
  onPress: () => void;
  disabled?: boolean;
  size?: number;
  iconSize?: number;
  round?: boolean;
}) {
  const size = () => props.size ?? 30;
  const iconSize = () => props.iconSize ?? 19;
  return (
    <Button
      accessibilityLabel={props.label}
      onPress={props.onPress}
      disabled={props.disabled}
      hoverStyle={props.disabled ? undefined : { backgroundColor: props.round ? VIEWER_ACTION_HOVER : "rgba(255,255,255,0.16)" }}
      class="items-center justify-center"
      style={{
        width: size(),
        height: size(),
        padding: 0,
        borderRadius: props.round ? 999 : 15,
        backgroundColor: props.round ? VIEWER_ACTION_BG : "transparent",
        opacity: props.disabled ? 0.45 : 1,
      }}
    >
      <Image src={props.icon} style={{ width: iconSize(), height: iconSize(), tintColor: "#ffffff" }} />
    </Button>
  );
}

/** 房间图片全屏预览：对照 v0.2.7 的 Element Plus image viewer 与自定义下载工具条。 */
export function RoomImageViewer(props: {
  items: () => RoomImagePreviewItem[];
  index: () => number;
  downloading: () => boolean;
  onIndex: (index: number) => void;
  onClose: () => void;
  onDownload: (item: RoomImagePreviewItem) => void;
}) {
  const zoom = signal(1);
  const rotation = signal(0);
  const offsetX = signal(0);
  const offsetY = signal(0);
  const loadedSize = signal<{ width: number; height: number } | null>(null);
  const failed = signal(false);
  const opening = signal(true);
  let lastResetKey = "";
  let panStartX = 0;
  let panStartY = 0;
  let viewportRef: ViewRef | null = null;

  effect(() => {
    const timer = setTimeout(() => viewportRef?.focus(), 0);
    return () => clearTimeout(timer);
  });

  const currentItem = (): RoomImagePreviewItem => {
    const list = props.items();
    if (list.length === 0) return { id: "", url: "", width: 0, height: 0, nickname: "", timestampMs: 0 };
    const index = Math.min(Math.max(props.index(), 0), list.length - 1);
    return list[index];
  };

  const viewport = () => ({
    width: Math.max(160, windowSize().width - 96),
    height: Math.max(140, windowSize().height - 154),
  });

  const naturalSize = () => {
    const loaded = loadedSize();
    if (loaded && loaded.width > 0 && loaded.height > 0) return loaded;
    const item = currentItem();
    if (item.width > 0 && item.height > 0) return { width: item.width, height: item.height };
    return { width: 4, height: 3 };
  };

  /** 适应窗口：不放大原始小图，和原版 el-image viewer 的最大宽高约束一致。 */
  const fitSize = () => {
    const natural = naturalSize();
    const area = viewport();
    const scale = Math.min(area.width / natural.width, area.height / natural.height, 1);
    return {
      width: Math.max(1, Math.round(natural.width * scale)),
      height: Math.max(1, Math.round(natural.height * scale)),
    };
  };

  effect(() => {
    const list = props.items();
    const index = props.index();
    const item = list[index];
    const key = item ? `${index}:${item.id}:${item.url}` : `:${index}`;
    if (key === lastResetKey) return;
    lastResetKey = key;
    zoom.set(1);
    rotation.set(0);
    offsetX.set(0);
    offsetY.set(0);
    loadedSize.set(null);
    failed.set(false);
    opening.set(true);
    const timer = setTimeout(() => opening.set(false), 60);
    return () => clearTimeout(timer);
  });

  const canPan = () => zoom() > 1.001 || rotation() !== 0;

  function clampOffsets() {
    const size = fitSize();
    const area = viewport();
    const reachX = Math.max(0, (size.width * zoom() - area.width) / 2);
    const reachY = Math.max(0, (size.height * zoom() - area.height) / 2);
    offsetX.set(Math.max(-reachX, Math.min(reachX, offsetX())));
    offsetY.set(Math.max(-reachY, Math.min(reachY, offsetY())));
  }

  const panResponder = PanResponder.create({
    onMoveShouldSetPanResponder: (_event, gesture) => canPan() && (Math.abs(gesture.dx) > 2 || Math.abs(gesture.dy) > 2),
    onPanResponderGrant: () => {
      panStartX = offsetX();
      panStartY = offsetY();
    },
    onPanResponderMove: (_event, gesture) => {
      if (!canPan()) return;
      offsetX.set(panStartX + gesture.dx);
      offsetY.set(panStartY + gesture.dy);
    },
    onPanResponderRelease: () => clampOffsets(),
    onPanResponderTerminate: () => clampOffsets(),
  });

  const step = (direction: number) => {
    const list = props.items();
    if (list.length <= 1) return;
    props.onIndex(stepRoomImageIndex(props.index(), list.length, direction));
  };

  const zoomIn = () => zoom.set(stepRoomImageZoom(zoom(), 1));
  const zoomOut = () => zoom.set(stepRoomImageZoom(zoom(), -1));
  const rotateLeft = () => rotation.set(rotateRoomImage(rotation(), -1));
  const rotateRight = () => rotation.set(rotateRoomImage(rotation(), 1));
  const resetView = () => {
    zoom.set(1);
    rotation.set(0);
    offsetX.set(0);
    offsetY.set(0);
  };

  const handleKeyDown = (event: KeyEvent) => {
    if (event.isComposing) return;
    const key = event.key;
    if (key === "ArrowLeft") {
      if (props.items().length > 1) step(-1);
    } else if (key === "ArrowRight") {
      if (props.items().length > 1) step(1);
    } else if (key === "Escape") {
      props.onClose();
    }
  };

  const handleWheel = (event: { delta: { x: number; y: number }; deltaMode: "points" | "lines" }) => {
    const delta = event.delta.y * (event.deltaMode === "lines" ? 16 : 1);
    if (delta !== 0) zoom.set(applyRoomImageWheelZoom(zoom(), delta));
  };

  const handleImagePress = (event: PressEvent) => {
    if (event.clickCount !== 2) return;
    if (zoom() > 1.001) resetView();
    else zoom.set(Math.min(ROOM_IMAGE_MAX_ZOOM, 2));
  };

  const imageTransform = () =>
    `translate(${offsetX()}px, ${offsetY()}px) rotate(${rotation()}deg) scale(${zoom()})`;

  return (
    <Dialog
      open
      animation="fade"
      testID="room-image-dialog"
      accessibilityLabel="图片预览"
      closeOnEscape
      autoFocus={false}
      onCancel={props.onClose}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      style={{ flex: 1, width: "100%", height: "100%", alignItems: "center", justifyContent: "center", padding: 0, backgroundColor: "transparent" }}
    >
      <View
        ref={(node) => { viewportRef = node; }}
        testID="room-image-preview"
        focusable
        onKeyDown={handleKeyDown}
        onWheel={handleWheel}
        onPinch={(event) => {
          if (event.phase === "end") return;
          zoom.set(applyRoomImagePinchZoom(zoom(), event.delta));
        }}
        style={{ flex: 1, width: "100%", height: "100%", position: "relative", alignItems: "center", justifyContent: "center", overflow: "hidden" }}
      >
        {/* 点击遮罩空白关闭；图片、箭头、工具条位于其上层 */}
        <View
          testID="room-image-backdrop"
          onPress={props.onClose}
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: IMAGE_VIEWER_BACKDROP }}
        />

        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", pointerEvents: "box-none" }}>
          <If when={failed()}>
            <View class="items-center" style={{ gap: 8, pointerEvents: "none" }}>
              <Image src={UI_ICONS.close} style={{ width: 26, height: 26, tintColor: "rgba(255,255,255,0.52)" }} />
              <Text style={{ fontSize: 13, color: "rgba(255,255,255,0.72)" }}>图片加载失败</Text>
            </View>
          </If>
          <If when={!failed()}>
            <View
              testID="room-image-stage"
              {...panResponder.panHandlers}
              onPress={handleImagePress}
              style={{
                pointerEvents: "auto",
                transform: imageTransform(),
                transformOrigin: "center center",
              }}
            >
              <Image
                src={currentItem().url}
                onLoad={(event) => {
                  loadedSize.set({ width: event.size.width, height: event.size.height });
                  failed.set(false);
                }}
                onError={() => failed.set(true)}
                style={{
                  width: fitSize().width,
                  height: fitSize().height,
                  objectFit: "contain",
                  backgroundColor: "transparent",
                  pointerEvents: "none",
                }}
              />
            </View>
          </If>
        </View>

        <If when={props.items().length > 1}>
          <View style={{ position: "absolute", left: 28, top: 0, bottom: 0, justifyContent: "center", pointerEvents: "box-none" }}>
            <ViewerToolButton label="room-image-prev" icon={UI_ICONS.arrowLeft} onPress={() => step(-1)} round size={44} iconSize={22} />
          </View>
          <View style={{ position: "absolute", right: 28, top: 0, bottom: 0, justifyContent: "center", pointerEvents: "box-none" }}>
            <ViewerToolButton label="room-image-next" icon={UI_ICONS.arrowRight} onPress={() => step(1)} round size={44} iconSize={22} />
          </View>
        </If>

        <View style={{ position: "absolute", left: 0, right: 0, bottom: 34, alignItems: "center", pointerEvents: "box-none" }}>
          <View
            class="flex-row items-center"
            style={{
              height: 44,
              minWidth: 282,
              paddingLeft: 16,
              paddingRight: 16,
              justifyContent: "center",
              gap: 4,
              borderRadius: 22,
              backgroundColor: "rgba(96,98,102,0.97)",
              boxShadow: [{ x: 0, y: 8, blur: 24, spread: 0, color: "rgba(0,0,0,0.32)" }],
            }}
          >
            <ViewerToolButton label="room-image-zoom-out" icon={UI_ICONS.zoomOut} onPress={zoomOut} iconSize={20} />
            <ViewerToolButton label="room-image-zoom-in" icon={UI_ICONS.zoomIn} onPress={zoomIn} iconSize={20} />
            <ViewerToolButton label="room-image-scale-reset" icon={UI_ICONS.scaleToOriginal} onPress={resetView} iconSize={20} />
            <View style={{ width: 1, height: 24, marginLeft: 5, marginRight: 5, backgroundColor: "rgba(255,255,255,0.32)" }} />
            <ViewerToolButton label="room-image-rotate-left" icon={UI_ICONS.rotateLeft} onPress={rotateLeft} iconSize={20} />
            <ViewerToolButton label="room-image-rotate-right" icon={UI_ICONS.rotateRight} onPress={rotateRight} iconSize={20} />
            <View style={{ width: 1, height: 24, marginLeft: 5, marginRight: 5, backgroundColor: "rgba(255,255,255,0.32)" }} />
            <ViewerToolButton
              label="room-image-download"
              icon={UI_ICONS.download}
              onPress={() => props.onDownload(currentItem())}
              disabled={props.downloading()}
              iconSize={20}
            />
          </View>
        </View>

        <Button
          accessibilityLabel="room-image-preview-close"
          onPress={props.onClose}
          hoverStyle={{ backgroundColor: VIEWER_ACTION_HOVER }}
          class="items-center justify-center rounded-full"
          style={{ position: "absolute", right: 32, top: 28, width: 40, height: 40, padding: 0, backgroundColor: VIEWER_ACTION_BG }}
        >
          <Image src={UI_ICONS.close} style={{ width: 20, height: 20, tintColor: "#ffffff" }} />
        </Button>
      </View>
    </Dialog>
  );
}
