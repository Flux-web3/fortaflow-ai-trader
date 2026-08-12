import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { StatRow } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth/AuthProvider";

export const Route = createFileRoute("/settings")({
  head: () => ({
    meta: [
      { title: "Settings — FortaFlow" },
      {
        name: "description",
        content: "Manage your FortaFlow profile, default risk preferences and session.",
      },
      { property: "og:title", content: "Settings — FortaFlow" },
      { property: "og:description", content: "Profile and workspace preferences for FortaFlow." },
    ],
  }),
  component: SettingsPage,
});

function SettingsPage() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();

  return (
    <AppShell title="Settings">
      <div className="grid max-w-3xl gap-6">
        <Panel>
          <PanelHeader title="Profile" />
          <div className="divide-y divide-outline-variant pt-2">
            <StatRow label="Name" value={user?.name ?? "—"} />
            <StatRow label="Email" value={user?.email ?? "—"} />
            <StatRow label="Onboarding" value={user?.onboarded ? "Complete" : "Incomplete"} />
          </div>
        </Panel>

        <Panel>
          <PanelHeader title="Session" subtitle="Sign out of this device" />
          <Button
            variant="outline"
            className="mt-5"
            onClick={async () => {
              await signOut();
              navigate({ to: "/", replace: true });
            }}
          >
            Sign out
          </Button>
        </Panel>
      </div>
    </AppShell>
  );
}
