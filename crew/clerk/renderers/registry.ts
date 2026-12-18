// The Morning Report's styles, by name. MORNING_REPORT_STYLE picks one
// (default `coroner`). A new style is one new file in this folder and one entry
// in BUILT_IN_RENDERERS; the facts and report.ts do not change.

import { nonEmpty, type Env } from "../../surgeon/support.ts";
import { compareText } from "../text.ts";
import { coroner } from "./coroner.ts";
import type { Renderer } from "./renderer.ts";

export const STYLE_ENV = "MORNING_REPORT_STYLE";
export const DEFAULT_STYLE = "coroner";

const STYLE_NAME = /^[a-z][a-z\d-]*$/;

/** The styles that ship with AFTERLIFE. */
export const BUILT_IN_RENDERERS: readonly Renderer[] = [coroner];

const registry = new Map<string, Renderer>(BUILT_IN_RENDERERS.map((renderer) => [renderer.name, renderer]));

/** Add a style. Returns a function that removes it again. A name already taken is refused. */
export function registerRenderer(renderer: Renderer): () => void {
  if (!STYLE_NAME.test(renderer.name)) {
    throw new RangeError(`a style name is lower-case letters, digits and '-', got ${JSON.stringify(renderer.name)}`);
  }
  if (registry.has(renderer.name)) {
    throw new RangeError(`the style ${renderer.name} is already registered`);
  }
  registry.set(renderer.name, renderer);
  return () => {
    if (registry.get(renderer.name) === renderer) {
      registry.delete(renderer.name);
    }
  };
}

/** Every registered style, by name. */
export function styleNames(): string[] {
  return [...registry.keys()].sort(compareText);
}

export function rendererNamed(name: string): Renderer {
  const renderer = registry.get(name);
  if (renderer === undefined) {
    throw new RangeError(`unknown ${STYLE_ENV} ${name}; known styles: ${styleNames().join(", ")}`);
  }
  return renderer;
}

/** The style MORNING_REPORT_STYLE names, else the coroner. An unknown name throws. */
export function rendererFor(env: Env = process.env): Renderer {
  return rendererNamed(nonEmpty(env[STYLE_ENV]) ?? DEFAULT_STYLE);
}
