import { AiError, type AiStreamEvent, toAiErrorInfo } from "@cal/ai";
import type { IpcMainInvokeEvent } from "electron";
import { type AiCall, type AiReply, channels } from "../../shared/api";
import type { AiService } from ".";
import { isObject } from "./input";

// Only the envelope: the service checks the arguments, and `answer` the method.
const isCall = (value: unknown): value is AiCall => isObject(value) && Array.isArray(value.args);

// Lets Cal's windows call the service. `handleFrom` refuses any page but Cal's own.
export function registerAiIpc(
  handleFrom: (
    channel: string,
    fn: (event: IpcMainInvokeEvent, call: unknown) => Promise<AiReply>,
  ) => void,
  ai: AiService,
) {
  const answer = async ({ sender }: IpcMainInvokeEvent, call: unknown): Promise<unknown> => {
    if (!isCall(call)) throw new AiError("provider_error", "Invalid AI call.");
    switch (call.method) {
      case "state":
        return ai.state();
      case "setEnabled":
        return ai.setEnabled(...call.args);
      case "setDefaultModel":
        return ai.setDefaultModel(...call.args);
      case "toggleFavorite":
        return ai.toggleFavorite(...call.args);
      case "setPrivacy":
        return ai.setPrivacy(...call.args);
      case "connectApiKey":
        return ai.connectApiKey(...call.args);
      case "connectChatGpt":
        return ai.connectChatGpt(...call.args);
      case "connectClaudeAgent":
        return ai.connectClaudeAgent();
      case "cancelConnect":
        return ai.cancelConnect();
      case "disconnect":
        return ai.disconnect(...call.args);
      case "refreshModels":
        return ai.refreshModels(...call.args);
      case "clearCache":
        return ai.clearCache();
      case "clearAllConnections":
        return ai.clearAllConnections();
      case "cancel":
        return ai.cancel(...call.args);
      case "run": {
        const [request] = call.args;
        // Only the window that asked hears the answer, and closing it stops the request.
        const emit = (event: AiStreamEvent) => {
          if (!sender.isDestroyed()) sender.send(channels.aiEvent, event);
        };
        const stop = () => ai.cancel(request.requestId);
        sender.once("destroyed", stop);
        try {
          return await ai.run(request, emit);
        } finally {
          sender.off("destroyed", stop);
        }
      }
      default:
        throw new AiError("provider_error", "Unknown AI method.");
    }
  };
  // Electron keeps only the message of an error thrown here, so errors go back as data.
  handleFrom(channels.aiCall, async (event, call) => {
    try {
      return { ok: true, value: await answer(event, call) };
    } catch (error) {
      return { ok: false, error: toAiErrorInfo(error) };
    }
  });
}
