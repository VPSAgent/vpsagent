import type { Disguise } from "./disguise";

type Props = Record<string, unknown>;

/** Attributes that people can see or hear. */
const READABLE = [
  "title",
  "alt",
  "placeholder",
  "label",
  "aria-label",
  "aria-description",
  "aria-valuetext",
];
const EMPTY_IMAGE =
  "data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E";
const BLOCKED_LINK = "Off in streamer mode: opening this would show the real address.";

interface LinkEvent {
  defaultPrevented: boolean;
  preventDefault(): void;
  key?: string;
  currentTarget: { click(): void };
}
type Handler = ((event: LinkEvent) => void) | undefined;

/** Text in `children`, as deep as arrays go. Elements in it already had their turn. */
function hideChildren(children: unknown, hide: (text: string) => string): unknown {
  if (typeof children === "string") return hide(children);
  if (typeof children === "number" || typeof children === "bigint") return hide(String(children));
  if (Array.isArray(children)) {
    const result = children.map((child) => hideChildren(child, hide));
    return result.some((child, i) => child !== children[i]) ? result : children;
  }
  return children;
}

/** A bar's length says as much as the number next to it. */
function hideMeter(style: unknown): unknown {
  if (typeof style !== "object" || style === null) return style;
  const { transform, width } = style as Props;
  if (typeof transform === "string" && transform.startsWith("scaleX(")) {
    return { ...style, transform: "scaleX(0.5)" };
  }
  if (typeof width === "string" && /^[\d.]+%$/.test(width) && width !== "100%") {
    return { ...style, width: "50%" };
  }
  return style;
}

/**
 * Browsers show where a link goes in a corner of the window, including the dashboard's own
 * address. So links lose their address, and pages of the dashboard are opened by hand.
 */
function hideLink(props: Props, href: string, disguise: Disguise, goTo: (hash: string) => void) {
  const inDashboard = href.startsWith("#");
  if (!inDashboard && disguise.text(href) === href) return;
  delete props["href"];
  delete props["target"];
  props["role"] ??= "link";
  if (!inDashboard) {
    props["aria-disabled"] = true;
    props["title"] = BLOCKED_LINK;
    return;
  }
  const onClick = props["onClick"] as Handler;
  const onKeyDown = props["onKeyDown"] as Handler;
  props["tabIndex"] ??= 0;
  props["onClick"] = (event: LinkEvent) => {
    onClick?.(event);
    if (!event.defaultPrevented) goTo(href);
  };
  props["onKeyDown"] = (event: LinkEvent) => {
    onKeyDown?.(event);
    if (event.key === "Enter" && !event.defaultPrevented) {
      event.preventDefault();
      event.currentTarget.click();
    }
  };
}

const openPage = (hash: string) => {
  window.location.hash = hash;
};

/**
 * What a viewer may see of an element. `type` is a tag name for real page elements; for
 * components only the text between their tags is changed, because the rest is data they need.
 */
export function hideProps(
  type: unknown,
  original: Props,
  disguise: Disguise,
  goTo: (hash: string) => void = openPage,
): Props {
  const onlyDots = type === "pre" || original["data-private"] !== undefined;
  const hide = onlyDots ? disguise.dots : disguise.text;
  const children = hideChildren(original["children"], hide);
  if (typeof type !== "string") {
    return children === original["children"] ? original : { ...original, children };
  }

  const props: Props = { ...original };
  if ("children" in original) props["children"] = children;
  for (const name of READABLE) {
    const value = props[name];
    if (typeof value === "string") props[name] = hide(value);
  }
  if (props["style"]) props["style"] = hideMeter(props["style"]);
  if (type === "img") props["src"] = EMPTY_IMAGE;
  if (type === "a" && typeof props["href"] === "string") {
    hideLink(props, props["href"], disguise, goTo);
  }
  // Otherwise the browser offers what was typed here before.
  if ((type === "input" || type === "textarea") && props["type"] !== "password") {
    props["autoComplete"] = "off";
  }
  return props;
}
