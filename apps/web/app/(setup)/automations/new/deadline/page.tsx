import { Suspense } from "react";

import { LoadingShell } from "../../../../../src/scaffold/loading-shell.tsx";

import { DeadlineSetup } from "../../../../../src/setup/deadline-setup.tsx";

export default function NewDeadlineAutomationPage() {
  return (
    <Suspense fallback={<LoadingShell layout="setup" />}>
      <DeadlineSetup />
    </Suspense>
  );
}
