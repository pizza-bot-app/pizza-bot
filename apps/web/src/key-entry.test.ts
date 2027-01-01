import { describe, expect, it } from "vitest";
import { travelsPrivately } from "./key-entry.js";

describe("travelsPrivately", () => {
  it.each([
    ["https://pizza.example", "https://pizza.example/", true],
    ["", "https://pizza.example/", true],
    ["http://localhost:8080", "http://127.0.0.1:5173/", true],
    ["https://pizza.example", "app://pizza-bot/", true],
    ["", "http://pizza.example/", false],
    ["http://192.0.2.10:8080", "http://localhost:5173/", false],
    ["http://127.0.0.1.example", "http://localhost:5173/", false],
  ])("api %s from page %s: %s", (api, page, expected) => {
    expect(travelsPrivately(api, page)).toBe(expected);
  });
});
