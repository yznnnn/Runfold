import type { VisualRenderer } from "./types";

export const VISUAL_LANGUAGE_PREFIX = "runfoldviz-";

const renderers = new Map<string, VisualRenderer>();

export function normalizeVisualLanguage(language: string): string {
  return language.trim().toLowerCase();
}

export function isVisualLanguage(language: string): boolean {
  return normalizeVisualLanguage(language).startsWith(VISUAL_LANGUAGE_PREFIX);
}

export function registerRenderer(renderer: VisualRenderer): void {
  renderers.set(normalizeVisualLanguage(renderer.language), renderer);
}

export function getRenderer(language: string): VisualRenderer | undefined {
  return renderers.get(normalizeVisualLanguage(language));
}

export function listRenderers(): VisualRenderer[] {
  return Array.from(renderers.values());
}
