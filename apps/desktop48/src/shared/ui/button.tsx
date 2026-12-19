/**
 * 统一的可点击控件：NSH 的 `<Button>` 按设计只负责按压/无障碍语义，不带默认手型光标
 * （原版 Electron 是靠各组件 CSS 的 `cursor: pointer` 逐处兜的）。这里统一补上：
 * 可用按钮显示手型，禁用按钮显示禁止光标，避免每个页面各自漏配。
 */
import { Button as BaseButton } from "nsh/base";
import type { ButtonProps } from "nsh/base";

export function Button(props: ButtonProps) {
  const classes = () => [props.class, props.disabled ? "cursor-not-allowed" : "cursor-pointer"].filter(Boolean).join(" ");
  return <BaseButton {...props} class={classes()} />;
}
