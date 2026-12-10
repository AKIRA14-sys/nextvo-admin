import type { AnchorHTMLAttributes, ReactNode } from "react";

/** `next/link` as a plain anchor, for the jsdom harness. */
export default function Link({
  href,
  children,
  ...rest
}: { href: string; children: ReactNode } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a href={href} {...rest}>
      {children}
    </a>
  );
}
