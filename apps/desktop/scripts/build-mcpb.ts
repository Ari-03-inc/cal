/*
 * Builds what AI assistants need to reach Cal on this Mac, in out/mcp:
 * - cal-mcp.mjs, the stdio adapter (src/mcp/stdio.ts) as one file for any Node 18 or later
 * - Cal-Local.mcpb, the same for Claude Desktop: a ZIP with a manifest and an icon
 * Both go into the app's Resources (electron-builder.yml).
 */
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import desktop from "../package.json";

const root = join(import.meta.dir, "..");
const version = process.env.CAL_VERSION || desktop.version;

export const manifest = {
  manifest_version: "0.3",
  name: "cal-local",
  display_name: "Cal (Local Mac)",
  version,
  description: "Your calendar, to-dos and habits, from the Cal app on this Mac",
  long_description:
    'Lets Claude read your schedule, plan your to-dos into free time and make changes you agree to. Cal must be open, with "Let apps on this Mac use Cal" turned on in Settings > Connected apps.',
  author: { name: desktop.author },
  icon: "icon.png",
  server: {
    type: "node",
    entry_point: "server/cal-mcp.mjs",
    mcp_config: {
      command: "node",
      // Claude Desktop fills in where it unpacked the bundle.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: not a template of ours.
      args: ["${__dirname}/server/cal-mcp.mjs"],
    },
  },
  tools_generated: true,
  compatibility: { platforms: ["darwin"], runtimes: { node: ">=18.0.0" } },
};

// Writes both files to `to` and returns their paths.
export async function buildMcpb(to = join(root, "out/mcp")) {
  // zip runs in another folder.
  const out = resolve(to);
  const adapter = join(out, "cal-mcp.mjs");
  const bundle = join(out, "Cal-Local.mcpb");
  mkdirSync(out, { recursive: true });
  const built = await Bun.build({
    entrypoints: [join(root, "src/mcp/stdio.ts")],
    target: "node",
    format: "esm",
  });
  const [file] = built.outputs;
  if (!built.success || !file) throw new AggregateError(built.logs, "Couldn't bundle the adapter");
  await Bun.write(adapter, file);
  chmodSync(adapter, 0o755);

  const staging = mkdtempSync(join(tmpdir(), "cal-mcpb-"));
  try {
    mkdirSync(join(staging, "server"));
    await Bun.write(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    copyFileSync(adapter, join(staging, "server/cal-mcp.mjs"));
    copyFileSync(join(root, "../mobile/assets/icon.png"), join(staging, "icon.png"));
    // zip adds to an archive that is already there.
    rmSync(bundle, { force: true });
    const zip = Bun.spawnSync(
      ["zip", "-X", "-q", bundle, "manifest.json", "server/cal-mcp.mjs", "icon.png"],
      { cwd: staging, stderr: "inherit" },
    );
    if (zip.exitCode !== 0) throw new Error("zip failed");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { adapter, bundle };
}

if (import.meta.main) {
  const { adapter, bundle } = await buildMcpb();
  console.log(`Built ${adapter}\nBuilt ${bundle}`);
}
