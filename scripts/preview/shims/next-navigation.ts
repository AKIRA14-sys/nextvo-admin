/**
 * `next/navigation` for the jsdom harness.
 *
 * The call page reads one query parameter and renders one link. Bundling a router to test
 * that would be testing Next, not the call screen — so the two hooks the page actually
 * imports are provided here, and `useSearchParams` reads the real jsdom URL.
 */
export function useSearchParams(): URLSearchParams {
  return new URL(
    (globalThis as { window?: { location?: { href?: string } } }).window?.location?.href ?? "http://localhost/",
  ).searchParams;
}

export function useRouter() {
  return {
    push: () => undefined,
    replace: () => undefined,
    back: () => undefined,
    forward: () => undefined,
    refresh: () => undefined,
    prefetch: () => undefined,
  };
}

export function usePathname(): string {
  return (globalThis as { window?: { location?: { pathname?: string } } }).window?.location?.pathname ?? "/";
}
