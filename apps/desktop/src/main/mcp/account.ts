import type { LocalStore } from "@cal/sync";

/*
 * Whose records the store holds, and how many times that has changed. The count tells A, then
 * B, then A again apart from A all along: work started before must not go on after.
 */

export interface Account {
  user: string | undefined;
  generation: number;
}

export type AccountWatch = ReturnType<typeof watchAccount>;

export function watchAccount(store: LocalStore) {
  let account: Account = { user: store.user, generation: 0 };
  const listeners = new Set<() => void>();
  const look = () => {
    if (store.user === account.user) return;
    account = { user: store.user, generation: account.generation + 1 };
    for (const listener of listeners) listener();
  };
  store.subscribe(look);
  return {
    current: (): Account => {
      look();
      return account;
    },
    // Runs `listener` as soon as another account's records are in the store.
    onChange(listener: () => void) {
      listeners.add(listener);
    },
  };
}
