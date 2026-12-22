import type { ReactNode } from "react";
import { useNexus, type PageId } from "./lib/store";
import { Sidebar, TopBar, PausedBanner } from "./components/Shell";
import { JoinReviewModal, GuardModal } from "./components/SessionModals";
import { SetupWizard } from "./components/SetupWizard";
import { EmptyState } from "./components/ui";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { OverviewPage } from "./pages/Overview";
import { ProjectsPage } from "./pages/Projects";
import { HostJoinPage } from "./pages/HostJoin";
import { ActivityPage } from "./pages/Activity";
import { FilesPage } from "./pages/Files";
import { DevelopersPage } from "./pages/Developers";
import { AgentsPage } from "./pages/Agents";
import { TasksPage } from "./pages/Tasks";
import { ConflictsPage } from "./pages/Conflicts";
import { HistoryPage } from "./pages/History";
import { BackupsPage } from "./pages/Backups";
import { StudioPage } from "./pages/Studio";
import { NetworkPage } from "./pages/Network";
import { SettingsPage } from "./pages/Settings";
import { DiagnosticsPage } from "./pages/Diagnostics";

const PAGES: Record<PageId, () => ReactNode> = {
  overview: () => <OverviewPage />,
  projects: () => <ProjectsPage />,
  hostjoin: () => <HostJoinPage />,
  activity: () => <ActivityPage />,
  files: () => <FilesPage />,
  developers: () => <DevelopersPage />,
  agents: () => <AgentsPage />,
  tasks: () => <TasksPage />,
  conflicts: () => <ConflictsPage />,
  history: () => <HistoryPage />,
  backups: () => <BackupsPage />,
  studio: () => <StudioPage />,
  network: () => <NetworkPage />,
  settings: () => <SettingsPage />,
  diagnostics: () => <DiagnosticsPage />,
};

export function App() {
  const { bridge, page, pageArg, wizardOpen } = useNexus();
  if (!bridge) {
    return (
      <div className="fatal">
        <EmptyState title="Rojo Nexus backend not available" body="This window must be opened by the Rojo Nexus desktop app (window.nexus bridge missing)." />
      </div>
    );
  }
  return (
    <div className="app">
      <Sidebar />
      <div className="main">
        <TopBar />
        <PausedBanner />
        <main className="content" key={`${page}:${pageArg ?? ""}`}>
          <ErrorBoundary>{PAGES[page]()}</ErrorBoundary>
        </main>
      </div>
      {wizardOpen ? (
        <ErrorBoundary>
          <SetupWizard />
        </ErrorBoundary>
      ) : null}
      <JoinReviewModal />
      <GuardModal />
    </div>
  );
}
