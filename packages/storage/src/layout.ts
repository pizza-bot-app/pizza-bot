/** Canonical paths under the application data root. */
import path from "node:path";

export interface DataRootLayout {
  root: string;
  pluginsDir: string;
  pluginMaterializationsDir: string;
  skillsDir: string;
  agentsDir: string;
  memoriesDir: string;
  agentMemoryDir: string;
  graphsDir: string;
  mcpConfig: string;
  checkpointsDb: string;
  storeDb: string;
  appDb: string;
  providerKeys: string;
  attachmentsDir: string;
  logsDir: string;
  backupsDir: string;
}

export function resolveLayout(root: string): DataRootLayout {
  return {
    root,
    pluginsDir: path.join(root, "plugins"),
    pluginMaterializationsDir: path.join(root, "plugin-materializations"),
    skillsDir: path.join(root, "skills"),
    agentsDir: path.join(root, "agents"),
    memoriesDir: path.join(root, "memories"),
    agentMemoryDir: path.join(root, "agent-memory"),
    graphsDir: path.join(root, "graphs"),
    mcpConfig: path.join(root, ".mcp.json"),
    checkpointsDb: path.join(root, "checkpoints.sqlite"),
    storeDb: path.join(root, "store.sqlite"),
    appDb: path.join(root, "app.sqlite"),
    providerKeys: path.join(root, "provider-keys.json"),
    attachmentsDir: path.join(root, "attachments"),
    logsDir: path.join(root, "logs"),
    backupsDir: path.join(root, "backups"),
  };
}
