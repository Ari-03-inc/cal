import { useState } from "react";
import { aiErrorMessage } from "../../lib/ai";
import { Row, RowButton, SubmitButton } from "./controls";

/*
 * Connecting an account that signs in elsewhere: ChatGPT in the browser, or the Claude Code
 * on this Mac. It waits, can be given up on, and says here what went wrong.
 */

const isCancelled = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "cancelled";

export function useSignIn(connect: () => Promise<unknown>) {
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    waiting,
    error,
    // Resolves with whether it connected.
    start: async () => {
      setWaiting(true);
      setError(null);
      try {
        await connect();
        return true;
      } catch (reason) {
        if (!isCancelled(reason)) setError(aiErrorMessage(reason));
        return false;
      } finally {
        setWaiting(false);
      }
    },
  };
}

type SignIn = ReturnType<typeof useSignIn>;

export function SignInRow({
  label,
  note,
  action,
  waitingNote,
  disabled,
  primary,
  signIn: { waiting, error, start },
  onConnected,
}: {
  label: string;
  note: string;
  // The button's words.
  action: string;
  waitingNote: string;
  disabled?: boolean;
  // Whether it is what most people here should do.
  primary?: boolean;
  // Kept by the caller, so that it outlives the row.
  signIn: SignIn;
  onConnected?: () => void;
}) {
  const connect = async () => {
    if (await start()) onConnected?.();
  };
  return (
    <div className="[&+&]:border-t [&+&]:border-grid">
      <Row label={label} note={waiting ? waitingNote : note}>
        {waiting ? (
          <RowButton onClick={() => void window.cal.ai.cancelConnect()}>Cancel</RowButton>
        ) : primary ? (
          <SubmitButton disabled={disabled} onClick={() => void connect()}>
            {action}
          </SubmitButton>
        ) : (
          <RowButton disabled={disabled} onClick={() => void connect()}>
            {action}
          </RowButton>
        )}
      </Row>
      {error && (
        <p role="alert" className="px-3 pb-2 text-small text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
