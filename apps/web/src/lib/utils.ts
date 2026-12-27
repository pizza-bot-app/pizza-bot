import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function slugify(name: string, fallback: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .replace(/-$/, "");
  return slug || fallback;
}

const LABEL_ACRONYMS = new Set([
  "api",
  "arn",
  "aws",
  "html",
  "http",
  "https",
  "id",
  "json",
  "mcp",
  "sql",
  "uri",
  "url",
]);

export function formatArgumentLabel(key: string): string {
  const tokens = key
    .replace(/[_-]+/g, " ")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => {
      const lower = token.toLowerCase();
      return LABEL_ACRONYMS.has(lower) ? lower.toUpperCase() : lower;
    });
  if (tokens.length === 0) return key;
  if (!LABEL_ACRONYMS.has(tokens[0]!.toLowerCase())) {
    tokens[0] = tokens[0]!.charAt(0).toUpperCase() + tokens[0]!.slice(1);
  }
  return tokens.join(" ");
}
