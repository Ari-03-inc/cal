import type { DayStatus } from "@cal/domain";
import { ringDash, ringDot } from "@cal/theme";
import { Check, Pause } from "lucide-react-native";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useColors } from "../lib/theme";

// Small shared controls, each one a token recipe from research/07 §7, drawn for touch.

interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  // Box size in pt; the hit area is always at least 44pt.
  size?: 14 | 18 | 22;
  label: string;
}

// Things-style round-square checkbox: 1.5pt outline, accent fill with a white check.
export function Checkbox({ checked, onChange, size = 22, label }: CheckboxProps) {
  const colors = useColors();
  const slop = Math.max(0, (44 - size) / 2);
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      accessibilityLabel={label}
      hitSlop={slop}
      onPress={() => onChange(!checked)}
      className={`items-center justify-center rounded-xs ${checked ? "bg-accent" : "bg-canvas"}`}
      style={[
        { width: size, height: size },
        !checked && { borderWidth: 1.5, borderColor: colors["edge-strong"] },
      ]}
    >
      {checked && (
        <Check size={size - 6} color={colors.white} strokeWidth={3} absoluteStrokeWidth />
      )}
    </Pressable>
  );
}

interface RingProps {
  // 0–1 of the ring drawn; 1 shows a filled disc with a check.
  fraction: number;
  color: string;
  // Paused days get a dashed ring, covered days a dotted one, future and missed days a quiet one.
  status?: DayStatus | "future";
  size?: number;
  // Splits the ring into one arc per time, for a times-a-day habit (see habitDay).
  segments?: number;
}

// A progress ring for habits (12pt in the strip, larger in the Habits list).
export function Ring({ fraction, color, status = "open", size = 14, segments = 1 }: RingProps) {
  const colors = useColors();
  const stroke = size >= 24 ? 2.5 : 1.5;
  const r = size / 2 - stroke / 2 - 0.25;
  const c = 2 * Math.PI * r;
  if (fraction >= 1) {
    return (
      <View
        className="items-center justify-center rounded-full"
        style={{ width: size, height: size, backgroundColor: color }}
      >
        <Check size={size * 0.6} color={colors.white} strokeWidth={2.5} absoluteStrokeWidth />
      </View>
    );
  }
  const quiet = status !== "open";
  // Part-way, the rest of the ring steps back so the progress reads.
  const unlit = quiet || fraction > 0 ? colors["edge-strong"] : color;
  const paused = status === "paused" ? ringDash(c, size >= 32) : undefined;
  const covered = status === "covered" ? ringDot(c) : undefined;
  if (segments > 1 && !paused && !covered) {
    const gap = stroke + 0.5;
    const arc = c / segments - gap;
    const done = Math.round(fraction * segments);
    return (
      <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        {Array.from({ length: segments }, (_, index) => (
          <Circle
            // biome-ignore lint/suspicious/noArrayIndexKey: the arcs are their positions.
            key={index}
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={index < done ? color : unlit}
            strokeWidth={stroke}
            strokeDasharray={`${arc} ${c - arc}`}
            strokeDashoffset={-(index * (c / segments) + gap / 2)}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
          />
        ))}
      </Svg>
    );
  }
  const ring = (
    <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <Circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={paused ? colors["ink-3"] : unlit}
        strokeWidth={stroke}
        strokeDasharray={paused?.dashArray ?? covered?.dashArray}
        strokeDashoffset={paused?.dashOffset}
        strokeLinecap={covered ? "round" : "butt"}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      {fraction > 0 && (
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeDasharray={`${c * fraction} ${c}`}
          strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      )}
    </Svg>
  );
  if (!paused || fraction > 0 || size < 32) return ring;
  return (
    <View className="items-center justify-center" style={{ width: size, height: size }}>
      {ring}
      <View className="absolute">
        <Pause size={14} color={colors["ink-3"]} strokeWidth={1.5} absoluteStrokeWidth />
      </View>
    </View>
  );
}

// One choice in a wrapping row of pills, 36pt tall with a 44pt hit area.
export function Pill({
  label,
  on,
  onPress,
  accessibilityLabel,
  grow,
}: {
  label: string;
  on: boolean;
  onPress: () => void;
  accessibilityLabel?: string;
  // Shares the row's width equally instead of hugging its label.
  grow?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      accessibilityLabel={accessibilityLabel}
      hitSlop={4}
      onPress={onPress}
      className={`h-9 items-center justify-center rounded-full ${grow ? "flex-1" : "px-3.5"} ${
        on ? "bg-accent-soft" : "bg-hover active:bg-active"
      }`}
    >
      <Text className={`text-body font-medium ${on ? "text-accent" : "text-ink"}`}>{label}</Text>
    </Pressable>
  );
}

// Pick one of a few, as pills.
export function Pills<T extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly { value: T; label: string }[];
  value: T | undefined;
  onChange: (value: T) => void;
}) {
  return (
    <View className="flex-row flex-wrap gap-2">
      {options.map((option) => (
        <Pill
          key={option.value}
          label={option.label}
          on={option.value === value}
          onPress={() => onChange(option.value)}
        />
      ))}
    </View>
  );
}

interface ButtonProps {
  title: string;
  onPress: () => void;
  // Filled accent, outlined, or plain text; `destructive` turns plain red.
  kind?: "primary" | "secondary" | "plain" | "destructive";
  disabled?: boolean;
  icon?: ReactNode;
}

// A 44pt button in one of three weights.
export function Button({ title, onPress, kind = "secondary", disabled, icon }: ButtonProps) {
  const fill =
    kind === "primary"
      ? "bg-accent-solid"
      : kind === "secondary"
        ? "bg-hover active:bg-active"
        : "active:bg-hover";
  const text =
    kind === "primary"
      ? "text-white"
      : kind === "destructive"
        ? "text-danger"
        : kind === "plain"
          ? "text-accent"
          : "text-ink";
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      className={`h-11 flex-row items-center justify-center gap-2 rounded-lg px-4 ${fill} ${
        disabled ? "opacity-50" : ""
      }`}
    >
      {icon}
      <Text className={`text-body font-semibold ${text}`}>{title}</Text>
    </Pressable>
  );
}

// A sheet's top band: a grabber-sized gap, the title, and optional leading/trailing actions.
export function SheetHeader({
  title,
  left,
  right,
}: {
  title: string;
  left?: ReactNode;
  right?: ReactNode;
}) {
  return (
    <View className="h-14 flex-row items-center px-4">
      <View className="w-20 flex-row items-center">{left}</View>
      <Text className="flex-1 text-center text-title-3 font-semibold text-ink" numberOfLines={1}>
        {title}
      </Text>
      <View className="w-20 flex-row items-center justify-end">{right}</View>
    </View>
  );
}

// A text action for sheet headers ("Cancel", "Done"), with a 44pt hit area.
export function HeaderAction({
  title,
  onPress,
  bold,
  disabled,
}: {
  title: string;
  onPress: () => void;
  bold?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled}
      hitSlop={8}
      className={`h-11 justify-center ${disabled ? "opacity-40" : ""}`}
    >
      <Text className={`text-title-3 text-accent ${bold ? "font-semibold" : ""}`}>{title}</Text>
    </Pressable>
  );
}

// A grouped-list section label: sentence case, secondary color, on the 4pt grid.
export function SectionLabel({ children }: { children: string }) {
  return <Text className="mb-2 px-1 text-small font-medium text-ink-2">{children}</Text>;
}

// A grouped-list row: 44pt, hairline separator, optional trailing content.
export function Row({
  icon,
  title,
  value,
  onPress,
  last,
  children,
}: {
  icon?: ReactNode;
  title: string;
  value?: string;
  onPress?: () => void;
  last?: boolean;
  children?: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole={onPress ? "button" : undefined}
      onPress={onPress}
      disabled={!onPress}
      className="min-h-11 flex-row items-center gap-3 pl-4 active:bg-hover"
    >
      {icon}
      <View
        className={`min-h-11 flex-1 flex-row items-center gap-3 py-2 pr-4 ${
          last ? "" : "border-b border-grid"
        }`}
      >
        <Text className="flex-1 text-body text-ink" numberOfLines={1}>
          {title}
        </Text>
        {value !== undefined && (
          <Text className="text-body text-ink-3" style={{ fontVariant: ["tabular-nums"] }}>
            {value}
          </Text>
        )}
        {children}
      </View>
    </Pressable>
  );
}
