import { type HabitLog, type HeatLevel, heatMonths, heatWeeks } from "@cal/domain";
import { heatColors, type Palette } from "@cal/theme";
import { type ComponentRef, useMemo, useRef } from "react";
import { ScrollView, Text, View } from "react-native";
import Svg, { Rect } from "react-native-svg";
import { useApp } from "../lib/app";
import { hueFor } from "../lib/data";
import { useColors } from "../lib/theme";
import { formatMonthShort, formatWeekday } from "../lib/time";

const CELL = 11;
const PITCH = CELL + 3;
const LABELS = 20;

/*
 * A habit's year, as on the Mac: weeks as columns, each day a cell in the habit's hue. It
 * scrolls sideways and starts at this week. Cells are too small to tap, so days are
 * logged from the week row in the Habits list.
 */
export function HabitHeatmap({ log }: { log: HabitLog }) {
  const { habitToday: today, mode } = useApp();
  const colors = useColors();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const weeks = useMemo(() => heatWeeks(log, today), [log, today]);
  const fills = heatColors(hueFor(log.habit), mode);
  const width = weeks.length * PITCH;
  const done = weeks.flat().filter(({ level }) => level === "done").length;
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={`Past year: done on ${done} days`}
      className="flex-row"
    >
      <View className="w-9" style={{ paddingTop: LABELS }}>
        {weeks[0]?.map(({ day }, row) => (
          <View key={day} className="justify-center" style={{ height: PITCH }}>
            {row % 2 === 0 && (
              // Taller than its row; the rows between are empty.
              <Text className="absolute text-caption text-ink-3">{formatWeekday(day)}</Text>
            )}
          </View>
        ))}
      </View>
      <ScrollView
        ref={scroll}
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ paddingRight: 16 }}
        onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
      >
        <View style={{ width, height: LABELS + 7 * PITCH }}>
          {heatMonths(weeks).map(({ column, day }) => (
            <Text
              key={day}
              numberOfLines={1}
              className="absolute top-0 text-caption text-ink-3"
              style={{ left: column * PITCH }}
            >
              {formatMonthShort(day)}
            </Text>
          ))}
          <Svg width={width} height={7 * PITCH} style={{ marginTop: LABELS }}>
            {weeks.flatMap((week, column) =>
              week.map(
                ({ day, level }, row) =>
                  level && (
                    <Rect
                      key={day}
                      // Half a point in, so the 1pt outline stays inside the cell.
                      x={column * PITCH + 0.5}
                      y={row * PITCH + 1.5}
                      width={CELL - 1}
                      height={CELL - 1}
                      rx={2}
                      strokeWidth={1}
                      {...cellPaint(level, fills, colors, day === today)}
                    />
                  ),
              ),
            )}
          </Svg>
        </View>
      </ScrollView>
    </View>
  );
}

function cellPaint(
  level: HeatLevel,
  fills: ReturnType<typeof heatColors>,
  colors: Palette,
  today: boolean,
) {
  const ring = today ? colors["ink-2"] : undefined;
  if (level === "paused")
    return { fill: "none", stroke: ring ?? colors["edge-strong"], strokeDasharray: "2 2" };
  if (level === "off" || level === "open") return { fill: "none", stroke: ring ?? colors.grid };
  const fill = level === "missed" ? colors.hover : fills[level];
  return { fill, stroke: ring ?? fill };
}
