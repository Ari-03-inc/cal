import {
  type AiConnectionPublic,
  type AiPrivacyPrefs,
  type AiRole,
  type AiState,
  type ByokProviderId,
  normalizeEffort,
  PROVIDER_NAMES,
  sameModelRef,
  searchModels,
} from "@cal/ai";
import { router } from "expo-router";
import { ChevronDown, ChevronRight } from "lucide-react-native";
import { useState } from "react";
import {
  Alert,
  type GestureResponderEvent,
  Pressable,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { ai } from "../data/ai";
import {
  aiActions,
  aiErrorMessage,
  chosenModelText,
  connectionName,
  connectionOrigin,
  effortName,
  modelCountText,
  refreshedText,
  spokenHint,
  useAiState,
  useFreshModels,
} from "../lib/ai";
import { useColors, useMode } from "../lib/theme";
import { showActionSheet } from "../ui/actionSheet";
import { FavoriteButton, Tag } from "../ui/ai";
import { Button, HeaderAction, Pills, Row, SheetHeader } from "../ui/controls";
import { ModelPickerSheet, type PickerAnchor, pickerAnchor } from "./ModelPickerSheet";
import { ActionRow, Section } from "./SettingsSheet";

/*
 * Settings > AI, as a page sheet: the switch everything depends on, the user's API keys
 * and what they offer, which model does what, and what a request may include. Everything
 * here belongs to this device. Connections that need a Mac don't appear.
 */

const PROVIDERS = (["openai", "anthropic", "gemini", "xai"] as const).map((value) => ({
  value,
  label: PROVIDER_NAMES[value],
}));

const ROLES: readonly { role: AiRole; title: string }[] = [
  { role: "fast", title: "Fast" },
  { role: "smart", title: "Smart" },
];

const PRIVACY: readonly { key: keyof AiPrivacyPrefs; title: string }[] = [
  { key: "includeEventTitles", title: "Include event titles" },
  { key: "includeEventNotes", title: "Include event notes" },
  { key: "shareAvailability", title: "Share free/busy availability when requested" },
];

const STATUS = { error: "Error", expired: "Expired", disconnected: "Disconnected" };

export function AiSettingsSheet() {
  const state = useAiState();
  useFreshModels(state);
  const [adding, setAdding] = useState(false);
  // The role whose model is being chosen.
  const [picking, setPicking] = useState<AiRole | null>(null);
  // Where the row that opened the picker was tapped.
  const [anchor, setAnchor] = useState<PickerAnchor>();
  const { enabled, connections, preferences, vaultAvailable } = state;

  const removeAll = () =>
    Alert.alert(
      "Remove saved connections?",
      "This deletes every API key from this device, with your default models and favorites.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove All",
          style: "destructive",
          onPress: () => void aiActions.clearAllConnections(),
        },
      ],
    );

  return (
    <View className="flex-1 bg-sidebar">
      <SheetHeader
        title="AI"
        right={<HeaderAction title="Done" bold onPress={() => router.back()} />}
      />
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 40 }}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <View className="w-full max-w-[560px] gap-6 self-center">
          <Section
            title="AI features"
            note={
              enabled
                ? "Turning this off stops AI requests and model updates. Your connections stay saved."
                : "AI requests and automatic model updates are off. You can still connect accounts and refresh models manually."
            }
          >
            <SwitchRow
              title="AI features"
              value={enabled}
              onChange={(value) => void aiActions.setEnabled(value)}
              last
            />
          </Section>

          {!vaultAvailable && (
            <Text accessibilityRole="alert" className="px-1 text-small text-danger">
              The Keychain isn't available, so Cal can't save API keys on this device. Cal never
              stores a key unencrypted.
            </Text>
          )}

          {ai.storageFailed() && (
            <Text accessibilityRole="alert" className="px-1 text-small text-danger">
              Cal couldn't read its saved AI settings, so connections may be missing here. Remove
              saved connections still deletes every API key.
            </Text>
          )}

          <Section
            title="Connections"
            note="API keys stay in this device's Keychain and aren't synced."
          >
            {connections.map((connection) => (
              <Connection key={connection.id} state={state} connection={connection} />
            ))}
            {adding && vaultAvailable ? (
              <ApiKeyForm onClose={() => setAdding(false)} />
            ) : vaultAvailable ? (
              <ActionRow title="Add API key" last onPress={() => setAdding(true)} />
            ) : (
              <Row title="Add API key" value="Unavailable" last />
            )}
          </Section>

          <Section
            title="Default models"
            note="Fast is for Quick Entry, finding dates and simple edits. Smart is for Ask Cal, planning and constraints."
          >
            {ROLES.map(({ role, title }, index) => (
              <DefaultModel
                key={role}
                state={state}
                role={role}
                title={title}
                last={index === ROLES.length - 1}
                onPick={(event) => {
                  setAnchor(pickerAnchor(event));
                  setPicking(role);
                }}
              />
            ))}
          </Section>

          <Section
            title="Privacy"
            note="What a request may include beyond your own words. Availability is only the times you're busy."
          >
            {PRIVACY.map(({ key, title }, index) => (
              <SwitchRow
                key={key}
                title={title}
                value={preferences.privacy[key]}
                onChange={(value) => void aiActions.setPrivacy({ [key]: value })}
                last={index === PRIVACY.length - 1}
              />
            ))}
          </Section>

          <Section title="Storage">
            <ActionRow title="Clear cached models" onPress={() => void aiActions.clearCache()} />
            <ActionRow title="Remove saved connections" destructive last onPress={removeAll} />
          </Section>
        </View>
      </ScrollView>
      <ModelPickerSheet
        visible={picking !== null}
        anchor={anchor}
        title={picking === "smart" ? "Smart Model" : "Fast Model"}
        value={picking ? preferences.defaults[picking]?.model : undefined}
        onChoose={(model) => {
          if (!picking) return;
          const effort = normalizeEffort(model, preferences.defaults[picking]?.effort);
          void aiActions.setDefaultModel(picking, model, effort);
        }}
        onClose={() => setPicking(null)}
        // They are on this very sheet.
        onManage={() => undefined}
      />
    </View>
  );
}

// The whole row is the switch, for a finger and for VoiceOver.
function SwitchRow({
  title,
  value,
  onChange,
  last,
}: {
  title: string;
  value: boolean;
  onChange: (value: boolean) => void;
  last?: boolean;
}) {
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value }}
      accessibilityLabel={title}
      onPress={() => onChange(!value)}
      className="min-h-11 pl-4 active:bg-hover"
    >
      <View
        className={`min-h-11 flex-row items-center gap-3 py-2 pr-4 ${
          last ? "" : "border-b border-grid"
        }`}
      >
        <Text className="flex-1 text-body text-ink">{title}</Text>
        <Switch
          accessible={false}
          value={value}
          onValueChange={onChange}
          trackColor={{ true: colors["accent-solid"] }}
        />
      </View>
    </Pressable>
  );
}

// One saved connection: how it's doing, and, opened up, its models and what can be done.
function Connection({ state, connection }: { state: AiState; connection: AiConnectionPublic }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const { status, lastError } = connection;
  const name = connectionName(connection);
  const refreshing = state.refreshing.includes(connection.id);
  const summary = `${modelCountText(connection.modelCount)} · ${
    refreshing ? "Refreshing…" : refreshedText(connection.lastRefreshedAt)
  }`;
  const Chevron = open ? ChevronDown : ChevronRight;
  const disconnect = () =>
    Alert.alert(`Disconnect ${name}?`, "This deletes its API key from this device.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Disconnect",
        style: "destructive",
        onPress: () => void aiActions.disconnect(connection.id),
      },
    ]);
  return (
    <View className="border-b border-grid">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={[
          name,
          "API key",
          connection.keyHint && spokenHint(connection.keyHint),
          status !== "ready" && STATUS[status],
          summary,
          lastError && `${status === "ready" ? "Last refresh failed. " : ""}${lastError.message}`,
        ]
          .filter(Boolean)
          .join(", ")}
        onPress={() => setOpen(!open)}
        className="min-h-14 flex-row items-center gap-3 px-4 py-2 active:bg-hover"
      >
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className="text-body text-ink">{name}</Text>
            <Tag label="API key" />
            {connection.keyHint && (
              <Text className="text-small text-ink-3">{connection.keyHint}</Text>
            )}
            {status !== "ready" && (
              <Text className="text-small font-medium text-danger">{STATUS[status]}</Text>
            )}
          </View>
          <Text className="text-small text-ink-3" style={{ fontVariant: ["tabular-nums"] }}>
            {summary}
          </Text>
          {lastError && (
            <Text className={`text-small ${status === "ready" ? "text-ink-3" : "text-danger"}`}>
              {/* A list that couldn't be fetched leaves the old one working. */}
              {status === "ready" && "Last refresh failed. "}
              {lastError.message}
            </Text>
          )}
        </View>
        <Chevron size={16} color={colors["edge-strong"]} strokeWidth={1.5} absoluteStrokeWidth />
      </Pressable>
      {open && (
        <View className="border-t border-grid">
          <Models state={state} connection={connection} />
          <View className="flex-row">
            <View className="flex-1">
              <Button
                kind="plain"
                title={refreshing ? "Refreshing…" : "Refresh"}
                disabled={refreshing}
                onPress={() => void aiActions.refresh(connection.id)}
              />
            </View>
            <View className="flex-1">
              <Button kind="destructive" title="Disconnect" onPress={disconnect} />
            </View>
          </View>
        </View>
      )}
    </View>
  );
}

function Models({ state, connection }: { state: AiState; connection: AiConnectionPublic }) {
  const colors = useColors();
  const [query, setQuery] = useState("");
  const own = state.models
    .filter((model) => model.connectionId === connection.id)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const found = searchModels(own, [connection], query);
  return (
    <>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search models"
        placeholderTextColor={colors["ink-3"]}
        accessibilityLabel={`Search ${connectionName(connection)} models`}
        autoCapitalize="none"
        autoCorrect={false}
        clearButtonMode="while-editing"
        className="min-h-11 border-b border-grid px-4 text-body text-ink"
      />
      {found.length === 0 && (
        <Text className="px-4 py-4 text-center text-small text-ink-3">
          {own.length === 0 ? "No models yet. Refresh to load them." : "No matching models"}
        </Text>
      )}
      {found.map((model) => {
        const { effortLevels, verified } = model.capabilities;
        return (
          <View
            key={model.modelId}
            className="min-h-11 flex-row items-center border-b border-grid pl-4"
          >
            <View className="min-w-0 flex-1 py-2">
              <Text className="text-body text-ink">{model.displayName}</Text>
              {effortLevels.length > 0 && (
                <Text className="text-small text-ink-3">
                  Effort: {effortLevels.map(effortName).join(", ")}
                </Text>
              )}
            </View>
            {!verified && <Tag label="Unverified" />}
            <FavoriteButton
              model={model}
              favorites={state.preferences.favorites}
              origin={connectionOrigin(connection, state.connections)}
            />
          </View>
        );
      })}
    </>
  );
}

// A role's model, and its effort when the model has levels to choose from.
function DefaultModel({
  state,
  role,
  title,
  last,
  onPick,
}: {
  state: AiState;
  role: AiRole;
  title: string;
  last: boolean;
  onPick: (event: GestureResponderEvent) => void;
}) {
  const mode = useMode();
  const saved = state.preferences.defaults[role];
  const { text, disconnected } = chosenModelText(state, saved?.model);
  const model =
    saved && !disconnected
      ? state.models.find((each) => sameModelRef(each, saved.model))
      : undefined;
  const effort = model && normalizeEffort(model, saved?.effort);
  const levels = model?.capabilities.effortLevels ?? [];
  const pickEffort = () => {
    if (!model) return;
    const choose = (level?: string) => () => void aiActions.setDefaultModel(role, model, level);
    showActionSheet(
      `${title} model effort`,
      [
        { label: "Auto", run: choose() },
        ...levels.map((level) => ({ label: effortName(level), run: choose(level) })),
      ],
      mode,
    );
  };
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title} model, ${spokenHint(text).replaceAll(" · ", ", ")}`}
        onPress={onPick}
        className="min-h-11 pl-4 active:bg-hover"
      >
        {/* The model and its account wrap rather than lose their end. */}
        <View
          className={`min-h-11 flex-row items-center gap-3 py-2 pr-4 ${
            last && levels.length === 0 && !disconnected ? "" : "border-b border-grid"
          }`}
        >
          <Text className="text-body text-ink">{title}</Text>
          <Text className="min-w-0 flex-1 text-right text-body text-ink-3">{text}</Text>
        </View>
      </Pressable>
      {disconnected && (
        <Text className={`px-4 py-2 text-small text-danger ${last ? "" : "border-b border-grid"}`}>
          Connection disconnected. Choose a model.
        </Text>
      )}
      {levels.length > 0 && (
        <Row
          title={`${title} effort`}
          value={effort ? effortName(effort) : "Auto"}
          last={last}
          onPress={pickEffort}
        />
      )}
    </>
  );
}

/*
 * Takes an API key to the Keychain, once the provider has accepted it. The key lives only
 * in this form's state, and leaves it as soon as it is sent, whether or not it's accepted.
 * Closing the form or choosing another provider forgets it too, so one provider's key can't
 * go to another.
 */
function ApiKeyForm({ onClose }: { onClose: () => void }) {
  const colors = useColors();
  const [provider, setProvider] = useState<ByokProviderId>("openai");
  const [apiKey, setApiKey] = useState("");
  const [label, setLabel] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = apiKey.trim() !== "" && !checking;

  const connect = async () => {
    if (!ready) return;
    const key = apiKey.trim();
    setApiKey("");
    setChecking(true);
    setError(null);
    try {
      await aiActions.connectApiKey({
        provider,
        apiKey: key,
        ...(label.trim() && { label: label.trim() }),
      });
      onClose();
    } catch (reason) {
      setError(aiErrorMessage(reason));
      setChecking(false);
    }
  };
  const field = "min-h-11 rounded-lg bg-hover px-4 text-body text-ink";
  return (
    <View className="gap-3 p-4">
      <Pills
        options={PROVIDERS}
        value={provider}
        // The key being checked is already on its way to the chosen one.
        onChange={(next) => {
          if (checking || next === provider) return;
          setProvider(next);
          setApiKey("");
          setError(null);
        }}
      />
      <TextInput
        autoFocus
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        textContentType="none"
        editable={!checking}
        value={apiKey}
        onChangeText={setApiKey}
        onSubmitEditing={() => void connect()}
        returnKeyType="done"
        placeholder={`${PROVIDER_NAMES[provider]} API key`}
        placeholderTextColor={colors["ink-3"]}
        accessibilityLabel="API key"
        className={field}
      />
      <TextInput
        autoCorrect={false}
        autoComplete="off"
        editable={!checking}
        value={label}
        onChangeText={setLabel}
        returnKeyType="done"
        placeholder="Label (optional)"
        placeholderTextColor={colors["ink-3"]}
        accessibilityLabel="Label, optional"
        className={field}
      />
      <Text className="text-small text-ink-3">
        Cal checks the key by listing its models, which is free.
      </Text>
      {error && (
        <Text accessibilityRole="alert" className="text-small text-danger">
          {error}
        </Text>
      )}
      {/* A check under way would still connect, so there is no cancelling it. */}
      <View className="flex-row gap-3">
        <View className="flex-1">
          <Button title="Cancel" disabled={checking} onPress={onClose} />
        </View>
        <View className="flex-1">
          <Button
            kind="primary"
            title={checking ? "Checking key…" : "Connect"}
            disabled={!ready}
            onPress={() => void connect()}
          />
        </View>
      </View>
    </View>
  );
}
