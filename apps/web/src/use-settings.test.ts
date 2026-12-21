import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@pizza-bot/core";
import type { ApiClient } from "./api-client.js";

const react = vi.hoisted(() => ({
  slots: [] as unknown[],
  index: 0,
  toast: vi.fn(),
}));

vi.mock("react", () => ({
  useCallback: <T>(callback: T) => callback,
  useEffect: () => {},
  useMemo: <T>(factory: () => T) => factory(),
  useRef: <T>(initial: T) => {
    const index = react.index++;
    react.slots[index] ??= { current: initial };
    return react.slots[index];
  },
  useState: <T>(initial: T | (() => T)) => {
    const index = react.index++;
    if (!(index in react.slots)) {
      react.slots[index] = typeof initial === "function" ? (initial as () => T)() : initial;
    }
    return [react.slots[index], (next: T | ((previous: T) => T)) => {
      react.slots[index] = typeof next === "function"
        ? (next as (previous: T) => T)(react.slots[index] as T)
        : next;
    }];
  },
}));

vi.mock("./components/AppToast.js", () => ({ useAppToast: () => react.toast }));

const { useSettings } = await import("./use-settings.js");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(initial: string[] = []) {
  let saved = initial;
  let offline = false;
  const requests: Array<{ model: string; favorite: boolean; result: ReturnType<typeof deferred<string[]>> }> = [];
  const client = {
    getSettings: async () => {
      if (offline) throw new Error("offline");
      return { ...DEFAULT_SETTINGS, favoriteModels: saved };
    },
    setFavoriteModel: (model: string, favorite: boolean) => {
      const result = deferred<string[]>();
      requests.push({ model, favorite, result });
      return result.promise;
    },
  } as unknown as ApiClient;
  const useFavorites = () => {
    react.index = 0;
    return useSettings(client).favoriteModels;
  };
  const settle = async (index: number, error?: Error) => {
    await vi.waitFor(() => expect(requests[index]).toBeDefined());
    const { model, favorite, result } = requests[index]!;
    if (error) result.reject(error);
    else {
      const others = saved.filter((id) => id !== model);
      saved = favorite ? [...others, model] : others;
      result.resolve(saved);
    }
    // Flush the hook's continuation, including the reload after a failure.
    await new Promise((done) => setTimeout(done, 0));
  };
  return { render: useFavorites, requests, settle, goOffline: () => void (offline = true) };
}

describe("useSettings favorite models", () => {
  beforeEach(() => {
    react.slots = [];
    react.index = 0;
    react.toast.mockClear();
  });

  it("shows each toggle at once and saves them in order", async () => {
    const { render, requests, settle } = setup();
    render().toggle("a:1");
    render().toggle("b:2");
    expect(render().ids).toEqual(["a:1", "b:2"]);

    await settle(0);
    expect(render().ids).toEqual(["a:1", "b:2"]);
    render().toggle("a:1");
    await settle(1);
    await settle(2);

    expect(requests.map(({ model, favorite }) => [model, favorite])).toEqual([
      ["a:1", true],
      ["b:2", true],
      ["a:1", false],
    ]);
    expect(render().ids).toEqual(["b:2"]);
  });

  it("keeps saved favorites when a model is starred before settings load", async () => {
    const { render, settle } = setup(["saved:1"]);
    render().toggle("new:2");
    await settle(0);
    expect(render().ids).toEqual(["saved:1", "new:2"]);
  });

  it("returns to the saved list and reports a failed save", async () => {
    const { render, settle } = setup(["saved:1"]);
    render().toggle("new:2");
    await settle(0, new Error("offline"));
    expect(render().ids).toEqual(["saved:1"]);
    expect(react.toast).toHaveBeenCalledWith(expect.objectContaining({ tone: "error" }));
  });

  it("restores the last saved list when two toggles of one model fail offline", async () => {
    const { render, settle, goOffline } = setup();
    render().toggle("a:1");
    await settle(0);
    goOffline();
    render().toggle("a:1");
    render().toggle("a:1");
    await settle(1, new Error("offline"));
    await settle(2, new Error("offline"));
    expect(render().ids).toEqual(["a:1"]);
  });
});
