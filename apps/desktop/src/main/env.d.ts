interface ImportMetaEnv {
  // Convex deployment URL for this build; defaults to the dev deployment.
  readonly MAIN_VITE_CONVEX_URL?: string;
  // "1" lets a personal build use the Claude Code signed in on the Mac (main/ai/claudeAgent.ts).
  readonly MAIN_VITE_ENABLE_CLAUDE_AGENT?: string;
  // "1" lets a packaged build offer "Sign in with ChatGPT" (main/ai/chatgptAuth.ts).
  readonly MAIN_VITE_ENABLE_CHATGPT_OAUTH?: string;
}
