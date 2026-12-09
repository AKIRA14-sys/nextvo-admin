import { redirect } from "next/navigation";
import { AdminShell } from "@/components/AdminShell";
import { IncomingCallHost } from "@/components/IncomingCallHost";
import { isAuthorizedAdmin } from "@/lib/supabase/config";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export default async function AdminLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const supabase = await getSupabaseServerClient();
  if (!supabase) redirect("/login?setup=1");
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();
  if (error || !user) redirect("/login");
  if (!isAuthorizedAdmin(user)) redirect("/unauthorized");
  // The overlay lives in the authenticated layout, not on one page: a call has to reach the
  // owner wherever they are, or it is not an incoming call. It renders nothing until
  // something is ringing, and it is inside the auth boundary because only a signed-in admin
  // can have a call.
  return (
    <AdminShell email={user.email || "Admin"}>
      {children}
      <IncomingCallHost />
    </AdminShell>
  );
}
