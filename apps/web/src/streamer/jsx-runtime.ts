import { Fragment, jsx as reactJsx, jsxs as reactJsxs } from "react/jsx-runtime";
import { hideProps } from "./hide-props";
import { currentDisguise } from "./mode";

/**
 * Every element of the dashboard is made here (see vite.config.ts), so nothing gets on the
 * screen without passing by streamer mode.
 */
type Make = typeof reactJsx;

const guarded =
  (make: Make): Make =>
  (type, props, key) => {
    const disguise = currentDisguise();
    return make(type, disguise ? hideProps(type, props as Record<string, unknown>, disguise) : props, key);
  };

export const jsx = guarded(reactJsx);
export const jsxs = guarded(reactJsxs);
export { Fragment };
