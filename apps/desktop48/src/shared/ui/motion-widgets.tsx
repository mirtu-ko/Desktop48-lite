import { Image, View, createMotion, effect, motions } from "nsh";

/**
 * 黑胶盘标：原版 7s 一圈的匀速自旋（详情常驻转，列表卡 hover 才转）。
 * 用原生 createMotion 在 UI 线程旋转，避免 JS 每帧驱动。
 */
export function VinylLabel(props: {
  coverUrl: string;
  spinning: () => boolean;
  diameter: number;
  borderWidth?: number;
  borderColor?: string;
}) {
  const spin = createMotion();

  effect(() => {
    if (!props.spinning()) {
      spin.stop();
      spin.reset();
      return;
    }
    void spin.play({ ...motions.spin, duration: 7000 });
    return () => spin.stop();
  });

  return (
    <View
      style={{
        width: props.diameter,
        height: props.diameter,
        borderRadius: 999,
        overflow: "hidden",
        backgroundColor: "#8a7ed6",
        borderWidth: props.borderWidth ?? 1.5,
        borderColor: props.borderColor ?? "#eee9fb",
        flexShrink: 0,
      }}
    >
      <View style={{ ...spin.style, width: "100%", height: "100%" }}>
        <Image src={props.coverUrl} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
        <View style={{ position: "absolute", left: "44%", top: "44%", width: "12%", height: "12%", borderRadius: 99, backgroundColor: "#1c1a24" }} />
      </View>
    </View>
  );
}

/**
 * 当前播放的三柱均衡器：原版 eq-bounce 0.9s，三柱依次延迟 0/200/400ms，
 * 播放时在 UI 线程循环，暂停时回到静态三柱。
 */
export function EqualizerBars(props: {
  playing: () => boolean;
  color?: string;
  width?: number;
  height?: number;
  gap?: number;
}) {
  const bars = [
    createMotion({ initial: { scaleY: 0.34 } }),
    createMotion({ initial: { scaleY: 0.34 } }),
    createMotion({ initial: { scaleY: 0.34 } }),
  ];
  const color = () => props.color ?? "#7467c7";
  const width = () => props.width ?? 3;
  const height = () => props.height ?? 12;
  const gap = () => props.gap ?? 2;
  const staticHeights = [7, 11, 5];

  effect(() => {
    if (!props.playing()) {
      bars.forEach((bar) => {
        bar.stop();
        bar.reset();
      });
      return;
    }
    bars.forEach((bar, index) => {
      void bar.play({
        keyframes: { scaleY: [0.34, 1, 0.34] },
        duration: 900,
        iterations: "infinite",
        delay: index * 200,
        easing: "easeInOut",
      });
    });
    return () => bars.forEach((bar) => bar.stop());
  });

  return (
    <View class="flex-row items-end" style={{ height: height(), gap: gap() }}>
      <If when={props.playing()}>
        {bars.map((bar) => (
          <View
            style={{
              ...bar.style,
              width: width(),
              height: height(),
              borderRadius: 1.5,
              backgroundColor: color(),
              transformOrigin: "bottom",
            }}
          />
        ))}
      </If>
      <If when={!props.playing()}>
        {staticHeights.map((barHeight) => (
          <View
            style={{
              width: width(),
              height: barHeight,
              borderRadius: 1.5,
              backgroundColor: color(),
            }}
          />
        ))}
      </If>
    </View>
  );
}
