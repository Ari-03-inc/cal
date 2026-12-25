import {
  type AiState,
  type CatalogModel,
  groupModelsForPicker,
  type ModelGroup,
  type ModelRef,
  modelKey,
  sameModelRef,
} from "@cal/ai";
import { Check } from "lucide-react-native";
import { type ReactNode, useState } from "react";
import {
  type GestureResponderEvent,
  Modal,
  Pressable,
  SectionList,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { aiActions, connectionName, connectionOrigin, spokenHint, useAiState } from "../lib/ai";
import { IS_PAD, useIsWide } from "../lib/device";
import { useColors } from "../lib/theme";
import { FavoriteButton, Tag } from "../ui/ai";
import { HeaderAction, SheetHeader } from "../ui/controls";

/*
 * Chooses a model from every connection: favorites first, then each connection's others,
 * with a search field. A page sheet on iPhone and in a narrow iPad window; in a wide one, a
 * card beside the row that was tapped. (React Native's Modal has no popover style.) It is a
 * component rather than a route, so whoever opens it gets the choice in `onChoose` and can
 * use it for a default or for a single request.
 */

// A point on the screen the card opens beside.
export interface PickerAnchor {
  x: number;
  y: number;
}

// Where a press happened in window coordinates (matching `useWindowDimensions` in
// `placeCard`, including offset Stage Manager windows). A press by VoiceOver or a keyboard
// has no place.
export function pickerAnchor({ nativeEvent }: GestureResponderEvent): PickerAnchor | undefined {
  const { pageX: x, pageY: y } = nativeEvent;
  return typeof x === "number" && typeof y === "number" ? { x, y } : undefined;
}

interface ModelPickerSheetProps {
  visible: boolean;
  // Without one, the card is in the middle of the window.
  anchor?: PickerAnchor;
  // What the choice is for, e.g. "Ask AI in Quick Entry".
  title: string;
  value: ModelRef | undefined;
  onChoose: (model: CatalogModel) => void;
  onClose: () => void;
  // Goes to the connections in AI settings, after the sheet has closed.
  onManage: () => void;
}

export function ModelPickerSheet({ visible, anchor, onClose, ...rest }: ModelPickerSheetProps) {
  const wide = useIsWide();
  if (IS_PAD && wide)
    return (
      <Modal
        visible={visible}
        transparent
        animationType="fade"
        // Unlike a page sheet, this one is upright only unless told otherwise.
        supportedOrientations={["portrait", "portrait-upside-down", "landscape"]}
        onRequestClose={onClose}
      >
        {visible && (
          <Card anchor={anchor} onClose={onClose}>
            <Picker onClose={onClose} {...rest} />
          </Card>
        )}
      </Modal>
    );
  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      allowSwipeDismissal
      onRequestClose={onClose}
    >
      {/* Mounted only while open, so each opening starts with an empty search. */}
      {visible && <Picker onClose={onClose} {...rest} />}
    </Modal>
  );
}

const CARD_WIDTH = 400;
const CARD_HEIGHT = 560;
const CARD_EDGE = 16;
// Clear of the tapped row's own text.
const CARD_GAP = 24;

// The iPad's popover: under the anchor, or over it when there's more room there, and always
// inside the window. A tap outside closes it.
function Card({
  anchor,
  onClose,
  children,
}: {
  anchor: PickerAnchor | undefined;
  onClose: () => void;
  children: ReactNode;
}) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const minTop = insets.top + CARD_EDGE;
  const maxBottom = height - insets.bottom - CARD_EDGE;
  const within = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
  const cardWidth = Math.min(CARD_WIDTH, width - 2 * CARD_EDGE);
  const x = anchor?.x ?? width / 2;
  let cardHeight = Math.min(CARD_HEIGHT, maxBottom - minTop);
  let top = (minTop + maxBottom - cardHeight) / 2;
  if (anchor) {
    const y = within(anchor.y, minTop, maxBottom);
    const below = maxBottom - y - CARD_GAP;
    const above = y - CARD_GAP - minTop;
    const under = below >= cardHeight || below >= above;
    cardHeight = Math.min(cardHeight, under ? below : above);
    top = under ? y + CARD_GAP : y - CARD_GAP - cardHeight;
  }
  return (
    <View className="flex-1" accessibilityViewIsModal onAccessibilityEscape={onClose}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close"
        onPress={onClose}
        className="absolute inset-0 bg-black/20"
      />
      <View
        className="absolute rounded-lg"
        style={{
          width: cardWidth,
          height: cardHeight,
          top,
          left: within(x - cardWidth / 2, CARD_EDGE, width - cardWidth - CARD_EDGE),
          shadowColor: "#000",
          shadowOpacity: 0.18,
          shadowRadius: 24,
          shadowOffset: { width: 0, height: 8 },
        }}
      >
        {/* Its own view: clipping the corners would clip the shadow too. */}
        <View className="flex-1 overflow-hidden rounded-lg bg-sidebar">{children}</View>
      </View>
    </View>
  );
}

function Picker({
  title,
  value,
  onChoose,
  onClose,
  onManage,
}: Omit<ModelPickerSheetProps, "visible" | "anchor">) {
  const state = useAiState();
  const { connections, models, preferences, refreshing } = state;
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  const sections = groupModelsForPicker(models, connections, preferences.favorites, query).map(
    (group) => ({ group, key: groupKey(group), data: group.models }),
  );
  const busy = refreshing.length > 0;
  return (
    <View className="flex-1 bg-sidebar" accessibilityViewIsModal>
      <SheetHeader title={title} left={<HeaderAction title="Cancel" onPress={onClose} />} />
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search models"
        placeholderTextColor={colors["ink-3"]}
        accessibilityLabel="Search models"
        autoCapitalize="none"
        autoCorrect={false}
        clearButtonMode="while-editing"
        returnKeyType="search"
        className="mx-4 mb-2 min-h-11 rounded-lg bg-canvas px-4 text-body text-ink"
      />
      <SectionList
        sections={sections}
        keyExtractor={modelKey}
        stickySectionHeadersEnabled={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 16 }}
        renderSectionHeader={({ section }) => <GroupHeading group={section.group} />}
        renderItem={({ item, section }) => (
          <ModelRow
            state={state}
            model={item}
            favorite={section.group.kind === "favorites"}
            selected={value !== undefined && sameModelRef(value, item)}
            onPress={() => {
              onClose();
              onChoose(item);
            }}
          />
        )}
        ListEmptyComponent={
          <Text className="px-4 py-10 text-center text-body text-ink-3">
            {connections.length === 0
              ? "Connect an AI provider in Settings"
              : models.length === 0
                ? "No models yet. Refresh to load them."
                : "No matching models"}
          </Text>
        }
      />
      <View
        className="flex-row flex-wrap justify-between border-t border-grid px-2"
        style={{ paddingBottom: IS_PAD ? 0 : insets.bottom }}
      >
        <FooterAction
          title={busy ? "Refreshing…" : "Refresh models"}
          disabled={busy || connections.length === 0}
          onPress={() => void aiActions.refresh()}
        />
        <FooterAction
          title="Manage connections"
          onPress={() => {
            onClose();
            onManage();
          }}
        />
      </View>
    </View>
  );
}

const groupKey = (group: ModelGroup) =>
  group.kind === "favorites" ? "favorites" : group.connection.id;

function GroupHeading({ group }: { group: ModelGroup }) {
  if (group.kind === "favorites")
    return (
      <Text accessibilityRole="header" className="px-1 pt-4 pb-2 text-small font-medium text-ink-2">
        Favorites
      </Text>
    );
  const { connection } = group;
  return (
    <View className="flex-row flex-wrap items-center gap-2 px-1 pt-4 pb-2">
      <Text accessibilityRole="header" className="text-small font-medium text-ink-2">
        {connectionName(connection)}
      </Text>
      {connection.keyHint && <Text className="text-small text-ink-3">{connection.keyHint}</Text>}
      <Tag label="API key" />
    </View>
  );
}

function ModelRow({
  state,
  model,
  favorite,
  selected,
  onPress,
}: {
  state: AiState;
  model: CatalogModel;
  // In the Favorites section, which doesn't say whose model it is.
  favorite: boolean;
  selected: boolean;
  onPress: () => void;
}) {
  const colors = useColors();
  const connection = state.connections.find(({ id }) => id === model.connectionId);
  const whose = connection && connectionOrigin(connection, state.connections);
  const origin = favorite && whose ? `${whose} · API key` : undefined;
  const { verified } = model.capabilities;
  return (
    <View className="mb-px flex-row items-center rounded-lg bg-canvas">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={[
          model.displayName,
          whose && `${spokenHint(whose)}, API key`,
          !verified && "Unverified",
        ]
          .filter(Boolean)
          .join(", ")}
        onPress={onPress}
        className="min-h-11 flex-1 flex-row items-center gap-3 rounded-lg py-2 pl-4 active:bg-hover"
      >
        <View className="w-4">
          {selected && (
            <Check size={16} color={colors.accent} strokeWidth={2} absoluteStrokeWidth />
          )}
        </View>
        <View className="min-w-0 flex-1">
          <Text className="text-body text-ink">{model.displayName}</Text>
          {origin && <Text className="text-small text-ink-3">{origin}</Text>}
        </View>
        {!verified && <Tag label="Unverified" />}
      </Pressable>
      <FavoriteButton
        model={model}
        favorites={state.preferences.favorites}
        origin={whose && spokenHint(whose)}
      />
    </View>
  );
}

function FooterAction({
  title,
  onPress,
  disabled,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      className={`min-h-11 justify-center px-3 ${disabled ? "opacity-50" : "active:opacity-60"}`}
    >
      <Text className="text-body text-accent">{title}</Text>
    </Pressable>
  );
}
