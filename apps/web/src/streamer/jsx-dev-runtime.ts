import * as dev from "react/jsx-dev-runtime";
import { hideProps } from "./hide-props";
import { currentDisguise } from "./mode";

type MakeDev = (type: unknown, props: Record<string, unknown>, ...rest: unknown[]) => unknown;
const make = (dev as unknown as { jsxDEV: MakeDev }).jsxDEV;

/** The same as jsx-runtime.ts, for `vite dev`. */
export const jsxDEV: MakeDev = (type, props, ...rest) => {
  const disguise = currentDisguise();
  return make(type, disguise ? hideProps(type, props, disguise) : props, ...rest);
};
export const Fragment = dev.Fragment;
