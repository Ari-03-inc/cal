import type { SyncedTable } from "@cal/backend/sync";
import { type Habit, type HabitEntry, habitLog } from "@cal/domain";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import { type Actions, createActions } from "./actions";
import { type Command, CommandRegistry } from "./commands";
import type { DataSource } from "./data";
import { History } from "./history";
import {
  type AccountSettings,
  type DeviceSettings,
  type DeviceStore,
  readAccountSettings,
  Settings,
} from "./settings";
import { LiveTables } from "./tables";

export interface Cal {
  source: DataSource;
  tables: LiveTables;
  history: History;
  actions: Actions;
  commands: CommandRegistry;
  settings: Settings;
}

// Device settings kept in memory only, for tests and tools.
const memoryStore = (): DeviceStore => {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
};

// Wires the app's data layer around one DataSource. Create once per window. `now` is
// the app's clock, which actions use for timestamps and "today" (fixed in fixture mode);
// `device` is where this device's settings live.
export function createCal(
  source: DataSource,
  now?: () => Date,
  device: DeviceStore = memoryStore(),
): Cal {
  const history = new History(source);
  return {
    source,
    tables: new LiveTables(source),
    history,
    actions: createActions(history, now),
    commands: new CommandRegistry(),
    settings: new Settings(source, device),
  };
}

const CalContext = createContext<Cal | null>(null);

export function CalProvider({ cal, children }: { cal: Cal; children: ReactNode }) {
  return <CalContext.Provider value={cal}>{children}</CalContext.Provider>;
}

export function useCal() {
  const cal = useContext(CalContext);
  if (!cal) throw new Error("useCal needs a <CalProvider>");
  return cal;
}

// Live rows of `table`; re-renders when the table changes. `loaded` is false until the
// first read finishes, so views can tell "empty" from "not yet loaded".
export function useTable<T extends SyncedTable>(table: T) {
  const { tables } = useCal();
  return useSyncExternalStore(
    (listener) => tables.subscribe(table, listener),
    () => tables.snapshot(table),
  );
}

// The live habit tables and calendar preference used by both apps.
export function useHabitData() {
  const habits = useTable("habits");
  const entries = useTable("habit_entries");
  const pauses = useTable("habit_pauses");
  const { weekStart } = useSettings().account;
  const logFor = useMemo(() => {
    // Group first so habitLog resolves the latest entry per day only within each habit.
    const grouped = new Map<string, HabitEntry[]>();
    for (const entry of entries.rows) {
      const group = grouped.get(entry.habit_uuid);
      if (group) group.push(entry);
      else grouped.set(entry.habit_uuid, [entry]);
    }
    const build = (habit: Habit) =>
      habitLog(habit, grouped.get(habit.uuid) ?? [], pauses.rows, weekStart);
    const logs = new Map(habits.rows.map((habit) => [habit.uuid, build(habit)]));
    return (habit: Habit) => logs.get(habit.uuid) ?? build(habit);
  }, [habits.rows, entries.rows, pauses.rows, weekStart]);
  return {
    habits: habits.rows,
    entries: entries.rows,
    pauses: pauses.rows,
    weekStart,
    logFor,
    loaded: habits.loaded && entries.loaded && pauses.loaded,
  };
}

export const useActions = () => useCal().actions;

// Labels of the next undo and redo steps, for menus and toasts.
export function useHistory() {
  const { history } = useCal();
  const nextUndo = useSyncExternalStore(
    (listener) => history.subscribe(listener),
    () => history.nextUndo,
  );
  const nextRedo = useSyncExternalStore(
    (listener) => history.subscribe(listener),
    () => history.nextRedo,
  );
  return { history, nextUndo, nextRedo };
}

/**
 * Registers `commands` while the calling component is mounted. Pass `deps` like
 * useEffect's: the commands are re-registered when they change.
 */
export function useCommands(build: () => readonly Command[], deps: readonly unknown[]) {
  const { commands } = useCal();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `deps` stands in for `build`.
  const list = useMemo(build, deps);
  useEffect(() => commands.register(list), [commands, list]);
}

// Every enabled command with its keys in effect, re-read when registrations or bindings
// change (for ⌘K); the `?` sheet passes `includeDisabled` to list shortcuts that only
// apply with a selection.
export function useCommandList(includeDisabled = false) {
  const { commands } = useCal();
  useSyncExternalStore(
    (listener) => commands.subscribe(listener),
    () => commands.version,
  );
  return commands.list(includeDisabled);
}

/**
 * Current settings, live: `account` follows every device (synced), `device` stays on this
 * one. Set them with `setAccount(key, value)` / `setDevice(key, value)`.
 */
export function useSettings() {
  const { settings } = useCal();
  const { rows } = useTable("settings");
  const account: AccountSettings = useMemo(() => readAccountSettings(rows), [rows]);
  const device: DeviceSettings = useSyncExternalStore(
    (listener) => settings.subscribeDevice(listener),
    () => settings.device,
  );
  return {
    account,
    device,
    setAccount: <K extends keyof AccountSettings>(key: K, value: AccountSettings[K]) =>
      settings.setAccount(key, value),
    setDevice: <K extends keyof DeviceSettings>(key: K, value: DeviceSettings[K]) =>
      settings.setDevice(key, value),
  };
}
