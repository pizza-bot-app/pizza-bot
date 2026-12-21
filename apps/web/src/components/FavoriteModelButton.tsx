import { Star } from "lucide-react";
import { L } from "../lexicon.js";
import type { ModelFavorites } from "../model-options.js";

export function FavoriteModelButton({
  modelId,
  modelName,
  favorites,
  tabIndex,
}: {
  modelId: string;
  modelName: string;
  favorites: ModelFavorites;
  tabIndex?: number;
}) {
  const favorite = favorites.ids.includes(modelId);
  const action = favorite ? L.modelFavoriteRemove : L.modelFavoriteAdd;
  return (
    <button
      type="button"
      className={`model-star${favorite ? " favorite" : ""}`}
      aria-label={`${action}: ${modelName}`}
      aria-pressed={favorite}
      title={action}
      tabIndex={tabIndex}
      // A click must not take focus from the search box, which owns arrow-key navigation.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => favorites.toggle(modelId)}
    >
      <Star size={14} aria-hidden="true" fill={favorite ? "currentColor" : "none"} />
    </button>
  );
}
