import type { AnchorHTMLAttributes, MouseEvent } from "react";
import { navigate } from "./useRoute";

/**
 * A link inside the app: a real `<a href>` (so it can be opened in a new tab,
 * copied, and reached by keyboard) that changes the route without a page
 * load on a plain click.
 */
export function Link({ to, onClick, children, ...rest }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const click = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || rest.target === "_blank") return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={click} {...rest}>
      {children}
    </a>
  );
}
