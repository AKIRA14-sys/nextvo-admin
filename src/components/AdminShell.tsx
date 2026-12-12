"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Bell, ChevronLeft, ChevronRight, LogOut, Menu, X, type LucideIcon } from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/browser";
import { PwaClient } from "@/components/PwaClient";
import { ADMIN_NAV_GROUPS, adminNav, bottomNav, navActiveHref, navCurrent } from "@/lib/admin-nav";

function Brand() {
  return (
    <div className="brand">
      <div className="brand-mark">
        NEXT<span>VO</span>
      </div>
      <span className="brand-caption">Admin</span>
    </div>
  );
}
function NavLinks({ collapsed, onNavigate }: { collapsed?: boolean; onNavigate?: () => void }) {
  const pathname = usePathname();
  // One active entry, always the most specific match: /zenitsu/suppliers highlights
  // "Zenitsu Suppliers" alone, never also "Zenitsu Chat".
  const activeHref = navActiveHref(pathname);
  return (
    <nav className="side-nav" aria-label="Main navigation">
      {ADMIN_NAV_GROUPS.map((group) => (
        <div key={group} style={{ marginBottom: 17 }}>
          <div className="side-label">{collapsed ? "···" : group}</div>
          <div className="nav-stack">
            {adminNav
              .filter((item) => item.group === group)
              .map((item) => {
                const active = item.href === activeHref;
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={onNavigate}
                    title={collapsed ? item.label : undefined}
                    aria-current={active ? "page" : undefined}
                    className={`nav-link${active ? " active" : ""}`}
                  >
                    <span className="nav-icon">
                      <Icon size={18} strokeWidth={1.8} />
                    </span>
                    {!collapsed && <span className="nav-text">{item.label}</span>}
                  </Link>
                );
              })}
          </div>
        </div>
      ))}
    </nav>
  );
}

export function AdminShell({ children, email }: { children: React.ReactNode; email: string }) {
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const current = navCurrent(pathname);
  const activeHref = navActiveHref(pathname);
  const mobileItems: Array<{ label: string; href: string; icon: LucideIcon }> = [
    ...bottomNav.map(({ label, href, icon }) => ({ label, href, icon })),
    { label: "More", href: "#more", icon: Menu },
  ];

  // Escape closes the mobile drawer: the backdrop click already did, and keyboard users
  // deserve the same exit. The listener exists only while the drawer is open, so there
  // is nothing to clean up when it is shut.
  useEffect(() => {
    if (!drawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawer(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawer]);
  async function logout() {
    await getSupabaseBrowserClient().auth.signOut({ scope: "local" });
    router.replace("/login");
    router.refresh();
  }
  return (
    <div className="admin-frame">
      <aside className={`sidebar${collapsed ? " collapsed" : ""}`}>
        <Brand />
        <NavLinks collapsed={collapsed} />
        <div className="side-spacer" />
        <div className="sidebar-foot">
          <button
            className="collapse-button"
            onClick={() => setCollapsed((value) => !value)}
            aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
          >
            {collapsed ? (
              <ChevronRight size={17} />
            ) : (
              <>
                <ChevronLeft size={17} />
                <span className="nav-text">Collapse sidebar</span>
              </>
            )}
          </button>
          <button className="collapse-button" onClick={logout}>
            <LogOut size={17} />
            <span className="nav-text">Sign out</span>
          </button>
        </div>
      </aside>
      <div className={`main-area${collapsed ? " sidebar-collapsed" : ""}`}>
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-title">Workspace</span>
            <ChevronRight size={14} color="#5f6d84" />
            <span style={{ fontSize: 12, color: "#5f6d84" }}>{current.group}</span>
            <ChevronRight size={14} color="#5f6d84" />
            <b style={{ fontSize: 13 }}>{current.label}</b>
          </div>
          <div className="topbar-actions">
            <span className="connection">
              <i className="status-dot" /> Secure admin session
            </span>
            <button className="icon-button" title="Notifications are not enabled in this version">
              <Bell size={18} />
            </button>
            <div className="avatar" title={email}>
              {(email[0] || "A").toUpperCase()}
            </div>
          </div>
        </header>
        <div className="mobile-top">
          <button className="icon-button" onClick={() => setDrawer(true)} aria-label="Open navigation">
            <Menu size={21} />
          </button>
          <div className="mobile-brand">
            <Brand />
          </div>
          <div className="mobile-actions">
            <button className="icon-button" title="Notifications are not enabled in this version">
              <Bell size={18} />
            </button>
            <div className="avatar" style={{ width: 31, height: 31 }}>
              {(email[0] || "A").toUpperCase()}
            </div>
          </div>
        </div>
        <PwaClient />
        <main className="content">
          {children}
          <div className="page-footer">NEXTVO Admin · Private workspace · No push notifications enabled</div>
        </main>
      </div>
      <nav className="bottom-nav mobile-safe" aria-label="Quick links">
        {mobileItems.map((item) => {
          const Icon = item.icon;
          // "More" reads as active only when the page belongs to no quick-bar
          // destination — the same most-specific-match rule the sidebar uses.
          const active =
            item.href === "#more" ? !bottomNav.some((link) => link.href === activeHref) : item.href === activeHref;
          return (
            <button
              key={item.label}
              className={`bottom-link${active ? " active" : ""}`}
              aria-current={active ? "page" : undefined}
              onClick={() => (item.href === "#more" ? setDrawer(true) : router.push(item.href))}
            >
              <Icon size={20} strokeWidth={1.8} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>
      {drawer && (
        <>
          <div className="drawer-backdrop" onClick={() => setDrawer(false)} />
          <div className="mobile-drawer" role="dialog" aria-modal="true" aria-label="Navigation">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <Brand />
              <button className="icon-button" onClick={() => setDrawer(false)} aria-label="Close navigation">
                <X size={19} />
              </button>
            </div>
            <NavLinks onNavigate={() => setDrawer(false)} />
            <div className="subtle-divider" />
            <button className="collapse-button" onClick={logout}>
              <LogOut size={17} /> Sign out
            </button>
          </div>
        </>
      )}
    </div>
  );
}
