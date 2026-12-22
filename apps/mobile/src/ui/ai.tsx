import { type CatalogModel, type ModelRef, sameModelRef } from "@cal/ai";
import { Star } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import { aiActions } from "../lib/ai";
import { useColors } from "../lib/theme";

// What the AI settings and the model picker both draw.

// A small gray pill for facts about a model or connection.
export function Tag({ label }: { label: string }) {
  return (
    <View className="rounded-sm bg-hover px-1.5 py-0.5">
      <Text className="text-caption text-ink-2">{label}</Text>
    </View>
  );
}

// Stars a model: a 44pt target beside the row it belongs to, never part of it.
export function FavoriteButton({
  model,
  favorites,
  origin,
}: {
  model: CatalogModel;
  favorites: readonly ModelRef[];
  // Whose model it is, where its name alone could be another connection's too.
  origin?: string;
}) {
  const colors = useColors();
  const on = favorites.some((ref) => sameModelRef(ref, model));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      accessibilityLabel={`Favorite ${[model.displayName, origin].filter(Boolean).join(", ")}`}
      onPress={() => void aiActions.toggleFavorite(model)}
      className="h-11 w-11 items-center justify-center active:opacity-60"
    >
      <Star
        size={18}
        color={on ? colors.warning : colors["ink-3"]}
        fill={on ? colors.warning : "none"}
        strokeWidth={1.5}
        absoluteStrokeWidth
      />
    </Pressable>
  );
}
