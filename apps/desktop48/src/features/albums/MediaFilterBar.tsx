/**
 * 通用两级筛选条（对照主仓库 `components/ui/FilterBar.vue`）。
 * 一级 + 二级筛选胶囊行，超过 `maxInline` 自动收起为下拉网格弹层，并支持一键重置。
 */

import { Image, Text, View, signal } from "nsh";
import { Button } from "../../shared/ui/button";
import { UI_ICONS } from "../../shared/ui/icons";
import { MOTION_COLORS, MOTION_SURFACE } from "../../shared/ui/chrome";

export interface MediaFilterOption {
  key: string;
  label: string;
  color?: string;
}

export interface MediaFilterRowConfig {
  label: string;
  allKey: string;
  value: string;
  options: readonly MediaFilterOption[];
  defaultAccent?: string;
  maxInline?: number;
}

function FilterRow(props: {
  config: () => MediaFilterRowConfig;
  popoverOpen: () => boolean;
  onTogglePopover: () => void;
  onClosePopover: () => void;
  onSelect: (key: string) => void;
  testPrefix: string;
}) {
  const accent = () => props.config().defaultAccent || "#7467c7";
  const maxInline = () => props.config().maxInline ?? 7;
  const inlineOptions = () => props.config().options.slice(0, maxInline());
  const overflowOptions = () => props.config().options.slice(maxInline());
  const activeInOverflow = () =>
    overflowOptions().find((opt) => opt.key === props.config().value) ?? null;

  return (
    <View class="flex-row items-center flex-wrap" style={{ gap: 6, position: "relative" }}>
      <Text style={{ fontSize: 12, fontWeight: 600, color: "#8e87a3", width: 34, flexShrink: 0 }}>
        {props.config().label}
      </Text>
      {inlineOptions().map((option) => {
        const active = props.config().value === option.key;
        const color = option.color || accent();
        return (
          <Button
            testID={`${props.testPrefix}-${option.key}`}
            accessibilityLabel={`${props.config().label}-${option.label}`}
            onPress={() => {
              props.onClosePopover();
              props.onSelect(option.key);
            }}
            class={`items-center justify-center rounded-full ${MOTION_COLORS}`}
            style={{
              height: 26,
              paddingLeft: 11,
              paddingRight: 11,
              backgroundColor: active ? color : "rgba(255,255,255,0.72)",
              borderWidth: 1,
              borderColor: active ? "transparent" : "rgba(116,103,199,0.14)",
            }}
            hoverStyle={active ? undefined : { backgroundColor: "rgba(116,103,199,0.10)" }}
          >
            <Text style={{ fontSize: 12, fontWeight: active ? 600 : 500, color: active ? "#ffffff" : "#4b4560" }}>
              {option.label}
            </Text>
          </Button>
        );
      })}
      <If when={overflowOptions().length > 0}>
        <View style={{ position: "relative" }}>
          <Button
            testID={`${props.testPrefix}-more`}
            accessibilityLabel={`${props.config().label}-更多`}
            onPress={props.onTogglePopover}
            class={`flex-row items-center justify-center rounded-full ${MOTION_SURFACE}`}
            style={{
              height: 26,
              gap: 4,
              paddingLeft: 10,
              paddingRight: 9,
              backgroundColor: activeInOverflow() ? accent() : "rgba(255,255,255,0.72)",
              borderWidth: 1,
              borderColor: activeInOverflow() ? "transparent" : "rgba(116,103,199,0.16)",
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: activeInOverflow() ? 600 : 500, color: activeInOverflow() ? "#ffffff" : "#4b4560" }}>
              {activeInOverflow() ? activeInOverflow()!.label : `更多 (${overflowOptions().length})`}
            </Text>
            <Image
              src={UI_ICONS.arrowDown}
              style={{
                width: 11,
                height: 11,
                tintColor: activeInOverflow() ? "#ffffff" : "#68617c",
                transform: props.popoverOpen() ? "rotate(180deg)" : undefined,
              }}
            />
          </Button>
          <If when={props.popoverOpen()}>
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 32,
                zIndex: 30,
                width: 320,
                maxHeight: 240,
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 6,
                padding: 10,
                borderRadius: 14,
                backgroundColor: "rgba(255,255,255,0.97)",
                borderWidth: 1,
                borderColor: "rgba(116,103,199,0.16)",
                boxShadow: [{ x: 0, y: 10, blur: 28, spread: -4, color: "rgba(31,27,46,0.18)" }],
              }}
            >
              {overflowOptions().map((option) => {
                const active = props.config().value === option.key;
                const color = option.color || accent();
                return (
                  <Button
                    testID={`${props.testPrefix}-${option.key}`}
                    accessibilityLabel={`${props.config().label}-${option.label}`}
                    onPress={() => {
                      props.onClosePopover();
                      props.onSelect(option.key);
                    }}
                    class={`items-center justify-center rounded-full ${MOTION_COLORS}`}
                    style={{
                      height: 26,
                      paddingLeft: 10,
                      paddingRight: 10,
                      backgroundColor: active ? color : "#f3f1fa",
                    }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: active ? 600 : 500, color: active ? "#ffffff" : "#4b4560" }}>
                      {option.label}
                    </Text>
                  </Button>
                );
              })}
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

export function MediaFilterBar(props: {
  primary: () => MediaFilterRowConfig;
  secondary?: () => MediaFilterRowConfig;
  onSelectPrimary: (key: string) => void;
  onSelectSecondary?: (key: string) => void;
  onReset: () => void;
  testPrefix?: string;
}) {
  const openWhich = signal<"primary" | "secondary" | null>(null);
  const hasActive = () =>
    props.primary().value !== props.primary().allKey
    || (props.secondary ? props.secondary()!.value !== props.secondary()!.allKey : false);

  return (
    <View
      style={{
        position: "relative",
        zIndex: openWhich() ? 20 : 1,
        flexDirection: "column",
        gap: 8,
        marginBottom: 12,
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 10,
        paddingBottom: 10,
        borderRadius: 14,
        backgroundColor: "rgba(255,255,255,0.72)",
        borderWidth: 1,
        borderColor: "rgba(116,103,199,0.10)",
      }}
    >
      <View class="flex-row items-start justify-between" style={{ gap: 10 }}>
        <View class="flex-1 min-w-0" style={{ flexDirection: "column", gap: 8 }}>
          <FilterRow
            config={props.primary}
            popoverOpen={() => openWhich() === "primary"}
            onTogglePopover={() => openWhich.set(openWhich() === "primary" ? null : "primary")}
            onClosePopover={() => openWhich.set(null)}
            onSelect={props.onSelectPrimary}
            testPrefix={`${props.testPrefix ?? "media-filter"}-p`}
          />
          <If when={props.secondary !== undefined}>
            <FilterRow
              config={() => props.secondary!()}
              popoverOpen={() => openWhich() === "secondary"}
              onTogglePopover={() => openWhich.set(openWhich() === "secondary" ? null : "secondary")}
              onClosePopover={() => openWhich.set(null)}
              onSelect={(key) => props.onSelectSecondary?.(key)}
              testPrefix={`${props.testPrefix ?? "media-filter"}-s`}
            />
          </If>
        </View>
        <If when={hasActive()}>
          <Button
            testID={`${props.testPrefix ?? "media-filter"}-reset`}
            accessibilityLabel="重置筛选"
            onPress={() => {
              openWhich.set(null);
              props.onReset();
            }}
            class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
            style={{
              height: 26,
              paddingLeft: 10,
              paddingRight: 10,
              flexShrink: 0,
              backgroundColor: "rgba(116,103,199,0.10)",
              borderWidth: 1,
              borderColor: "rgba(116,103,199,0.22)",
            }}
          >
            <Text style={{ fontSize: 12, fontWeight: 500, color: "#564aa6" }}>重置</Text>
          </Button>
        </If>
      </View>
    </View>
  );
}
