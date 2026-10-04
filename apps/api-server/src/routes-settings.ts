import { Hono } from "hono";
import {
  MAX_FAVORITE_MODELS,
  isGroundingJudgeSetting,
  isMaxToolCalls,
  isPromptAddendum,
  isQualifiedModelId,
  isThemePalette,
  isThemePreference,
  normalizeThemePalette,
  type AppSettingsPatch,
} from "@pizza-bot/core";
import type { AgentHost } from "./agent-host.js";
import { readJsonObject } from "./request-body.js";

export function settingsRoutes(host: AgentHost): Hono {
  const app = new Hono();

  app.get("/settings", (c) => c.json(host.settings.get()));

  app.put("/settings", async (c) => {
    const raw = await readJsonObject(c);
    const patch: AppSettingsPatch = {};
    if (isThemePreference(raw.theme)) patch.theme = raw.theme;
    if (isThemePalette(raw.palette)) patch.palette = normalizeThemePalette(raw.palette);
    if (isPromptAddendum(raw.customPromptAddendum)) patch.customPromptAddendum = raw.customPromptAddendum;
    if (typeof raw.enableMemories === "boolean") patch.enableMemories = raw.enableMemories;
    if (isMaxToolCalls(raw.maxToolCalls)) patch.maxToolCalls = raw.maxToolCalls;
    if (isMaxToolCalls(raw.maxSubagentToolCalls)) patch.maxSubagentToolCalls = raw.maxSubagentToolCalls;
    if (isGroundingJudgeSetting(raw.groundingJudge)) patch.groundingJudge = raw.groundingJudge;

    const before = host.settings.get();
    const settings = host.settings.patch(patch);
    // Await prompt-affecting rebuilds so the next turn cannot use stale settings.
    // The backend's live gate separately revokes memory I/O from active graphs.
    if (
      settings.customPromptAddendum !== before.customPromptAddendum ||
      settings.enableMemories !== before.enableMemories ||
      settings.maxToolCalls !== before.maxToolCalls ||
      settings.maxSubagentToolCalls !== before.maxSubagentToolCalls
    ) {
      await host.reloadSettings();
    }
    return c.json(settings);
  });

  app.put("/settings/favorite-models", async (c) => {
    const raw = await readJsonObject(c);
    if (!isQualifiedModelId(raw.model) || typeof raw.favorite !== "boolean") {
      return c.json({ error: "Body must be { model: \"provider:model\", favorite: boolean }." }, 400);
    }
    const current = host.settings.get().favoriteModels;
    if (raw.favorite && !current.includes(raw.model) && current.length >= MAX_FAVORITE_MODELS) {
      return c.json({ error: `At most ${MAX_FAVORITE_MODELS} favorite models can be saved.` }, 400);
    }
    return c.json({ favoriteModels: host.settings.setFavoriteModel(raw.model, raw.favorite) });
  });

  return app;
}
