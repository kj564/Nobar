"use client";

/**
 * LiquidGlass — React wrapper around @ybouane/liquidglass (WebGL).
 *
 * This is the REAL iOS 26 liquid glass effect: a fragment shader does
 * refraction, chromatic aberration, Fresnel, multi-light specular,
 * inner-stroke rim, and drop shadow. NOT CSS backdrop-filter.
 *
 * Usage:
 *   <LiquidGlassRoot>
 *     <img className="bg" src="/hero.jpg" alt="" />
 *     <h1 data-glass data-config='{"cornerRadius":28}'>Title</h1>
 *     <a data-glass data-config='{"button":true,"cornerRadius":28}' href="#">
 *       <span>Click</span>
 *     </a>
 *   </LiquidGlassRoot>
 *
 * Rules (from apple-design-skill + ybouane docs):
 *   - Glass elements MUST be direct children of the root container
 *   - Background content (img/div) MUST be a sibling inside root
 *   - The root itself is never captured — only its children
 *   - A <canvas> is injected as first child of each glass element
 *   - crossOrigin images need crossorigin="anonymous"
 *   - Dynamic content needs data-dynamic attribute
 */

import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type HTMLAttributes,
} from "react";

// Dynamic import to avoid SSR issues — the library uses window/WebGL.
let LiquidGlassModule: typeof import("@ybouane/liquidglass") | null = null;
async function loadLiquidGlass() {
  if (!LiquidGlassModule) {
    LiquidGlassModule = await import("@ybouane/liquidglass");
  }
  return LiquidGlassModule;
}

type LiquidGlassRootProps = HTMLAttributes<HTMLDivElement> & {
  children: ReactNode;
  /** Defaults merged into every glass element's data-config. */
  defaults?: Record<string, unknown>;
  /** Re-init when these deps change (e.g. new glass elements added). */
  deps?: unknown[];
};

/**
 * LiquidGlassRoot — wraps children in a container that the
 * LiquidGlass library treats as its "scene root". All [data-glass]
 * descendants (direct children) get the WebGL glass treatment.
 */
export function LiquidGlassRoot({
  children,
  defaults,
  deps = [],
  ...rest
}: LiquidGlassRootProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<{
    destroy: () => void;
  } | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      if (!rootRef.current) return;
      const { LiquidGlass } = await loadLiquidGlass();
      if (cancelled || !rootRef.current) return;

      // Collect all direct children with [data-glass] attribute.
      const glassElements = Array.from(
        rootRef.current.querySelectorAll<HTMLElement>(":scope > [data-glass]")
      );
      if (glassElements.length === 0) return;

      try {
        const instance = await LiquidGlass.init({
          root: rootRef.current,
          glassElements,
          defaults: defaults
            ? (defaults as never)
            : undefined,
        });
        if (cancelled) {
          instance.destroy();
          return;
        }
        instanceRef.current = instance;
        setReady(true);
      } catch (err) {
        console.warn("[LiquidGlass] init failed:", err);
      }
    }
    init();

    return () => {
      cancelled = true;
      if (instanceRef.current) {
        try {
          instanceRef.current.destroy();
        } catch {
          // ignore
        }
        instanceRef.current = null;
      }
      setReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return (
    <div ref={rootRef} data-lg-root data-lg-ready={ready} {...rest}>
      {children}
    </div>
  );
}

/**
 * Helper to build a data-config JSON string for a glass element.
 * Pass the config object, get a JSON string safe for HTML attributes.
 */
export function glassConfig(config: Record<string, unknown>): string {
  return JSON.stringify(config);
}

/**
 * Preset configs for common Nobar glass elements.
 * Values tuned from the ybouane defaults + apple-design-skill HIG recipe.
 */
export const GLASS_PRESETS = {
  /** Navbar / floating pill bar — regular variant, high blur for legibility */
  navbar: {
    cornerRadius: 999,
    blurAmount: 0.5,
    refraction: 0.5,
    chromAberration: 0.03,
    edgeHighlight: 0.08,
    specular: 0.3,
    fresnel: 0.8,
    shadowOpacity: 0.25,
    shadowSpread: 8,
    zRadius: 30,
  },
  /** Hero CTA primary button — prominent, bright specular */
  buttonPrimary: {
    button: true,
    cornerRadius: 14,
    blurAmount: 0.3,
    refraction: 0.69,
    chromAberration: 0.05,
    edgeHighlight: 0.1,
    specular: 0.5,
    fresnel: 1,
    shadowOpacity: 0.35,
    shadowSpread: 12,
    brightness: 0.05,
  },
  /** Secondary / icon button — subtle, clear variant */
  buttonSecondary: {
    button: true,
    cornerRadius: 999,
    blurAmount: 0.2,
    refraction: 0.4,
    edgeHighlight: 0.06,
    specular: 0.25,
    fresnel: 0.7,
    shadowOpacity: 0.2,
    shadowSpread: 6,
  },
  /** Modal / sheet panel — strong, opaque-ish for readability */
  panel: {
    cornerRadius: 24,
    blurAmount: 0.6,
    refraction: 0.3,
    chromAberration: 0.02,
    edgeHighlight: 0.05,
    specular: 0.2,
    fresnel: 0.5,
    shadowOpacity: 0.4,
    shadowSpread: 16,
    zRadius: 50,
  },
  /** Card badge (HD, rating) — tiny, minimal */
  badge: {
    cornerRadius: 6,
    blurAmount: 0.15,
    refraction: 0.3,
    edgeHighlight: 0.04,
    specular: 0.15,
    fresnel: 0.5,
    shadowOpacity: 0.15,
    shadowSpread: 4,
  },
  /** Floating dome (magnifier style) — bevelMode 1, strong refraction */
  floating: {
    floating: true,
    bevelMode: 1,
    cornerRadius: 30,
    zRadius: 30,
    blurAmount: 0,
    refraction: 1.2,
    edgeHighlight: 0.15,
    shadowOpacity: 0.2,
  },
} as const;
